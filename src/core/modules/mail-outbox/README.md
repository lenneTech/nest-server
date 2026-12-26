# Mail outbox

Mail that cannot go out because the SMTP server or the mail service is briefly unavailable is no longer lost. With
the outbox every mail of `EmailService` — the framework's auth mails (verification, password reset) included — is
**stored first** and delivered from the store, retried with backoff on a failure, by **exactly one replica**.

Without the outbox `EmailService` sends directly and a failed auth mail is only logged (auth mails are not awaited by
the request, so the user sees nothing).

## Switching it on

```typescript
// config.env.ts
mailOutbox: {},                                   // the defaults below
mailOutbox: { maxAttempts: 8, retryDelaySeconds: 60 },
```

Absent `mailOutbox`: `EmailService` sends directly, as before — no model, no table, no route. `{ enabled: false }`
pre-configures.

## How a mail travels

1. `EmailService.sendMail()` renders the templates, applies the production `jsonTransport` guard and the Hub mailbox
   (capture mode suppresses the send as before), then **stores** the rendered mail and answers at once:
   `{ accepted, messageId, outboxId, queued: true, rejected }`.
2. The replica that stored it starts a delivery run right away; every replica also looks for due mails every
   `pollIntervalSeconds` (and once at boot, for mails left over from a previous run).
3. A mail is **claimed** with one atomic statement (`updateOne`: MongoDB's `findOneAndUpdate`, SQL's
   `UPDATE … RETURNING`) — of several replicas exactly one gets it. A claim older than `lockSeconds` (its replica
   died mid-send) is taken over.
4. Delivered: status `sent`, the **content is removed at once** (it may carry a reset link), recipients, subject and
   times stay for `retention.sentDays`.
5. Failed: the next attempt after `retryDelaySeconds`, doubled per attempt up to `maxRetryDelaySeconds`. After
   `maxAttempts` the mail is `failed`, logged as an error (recipient masked, never the content; of the server's answer only the codes) and kept for
   `retention.failedDays`.

Every attempt carries the same Message-ID (`<entry-id.outbox@sender-domain>`). Delivery is **at least once**: a replica
that dies after the server accepted the mail and before it recorded the delivery leaves a claim another replica takes
over — the recipient may get it twice, with the same Message-ID. Keep `lockSeconds` above the SMTP timeouts.

**Not through the outbox:** a call with a transport of its own (`sendMail(…, { smtp })` — the outbox never stores
credentials and always delivers with `email.smtp`), Brevo and Mailjet template mails (sent directly; Better-Auth's
SMTP fallback after a Brevo failure does go through the outbox).

Attachments are stored with the mail: binary and streamed content as base64, `path` / `href` as they are (nodemailer
reads them at delivery, so the file must still exist then). Large attachments make large rows.

## Storage

The framework model `CoreMailOutboxEntry` — collection `mailOutbox` on MongoDB, table `mail_outbox` on SQL — follows
`database` like every other model (MongoDB, PostgreSQL, MySQL, MariaDB).

## Admin endpoints

| Route                                           |                                                                                           |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `GET /mail-outbox?status=failed&limit=&offset=` | stored mails **without their content**, newest first, `{ items, total }`                  |
| `POST /mail-outbox/:id/retry`                   | a failed mail gets a new round of attempts; 404 when there is no failed mail with this id |

`ADMIN` only; `mailOutbox.roles` adds global roles. Path: `mailOutbox.path`. In code: `CoreMailOutboxService.list()`,
`retry()`, `deliverDue()`, `purgeExpired()`.

## Configuration

| Key                    | Default                     |                                                             |
| ---------------------- | --------------------------- | ----------------------------------------------------------- |
| `maxAttempts`          | `10`                        | attempts before a mail is `failed`                          |
| `retryDelaySeconds`    | `30`                        | delay before the second attempt, doubled per attempt        |
| `maxRetryDelaySeconds` | `3600`                      | upper bound of the delay                                    |
| `pollIntervalSeconds`  | `10`                        | how often each replica looks for due mails                  |
| `lockSeconds`          | `900`                       | how long a claim holds before another replica may take over |
| `retention.sentDays`   | `7`                         | metadata of delivered mails; `false` keeps them             |
| `retention.failedDays` | `30`                        | failed mails; `false` keeps them                            |
| `roles` / `path`       | `[ADMIN]` / `'mail-outbox'` | admin endpoints                                             |

An invalid number falls back to its default. The retention purge runs every hour on one replica (a lease: Redis, else
the lease table of the default SQL source, else `cron-locks` in MongoDB).

## Extending

`CoreModule.forRoot(env, { mailOutbox: { service, controller } })` — `service` extends `CoreMailOutboxService` (e.g.
`retryDelayMs(attempts)` for another backoff), `controller` extends `CoreMailOutboxController`.

## Tests

`tests/mail-outbox.e2e-spec.ts` — a real SMTP server switched off and on, MongoDB and PostgreSQL: delivery after an
outage, two replicas delivering every mail once, Better-Auth's reset mail, failed mails for admins and their retry,
retention, and direct sending without the configuration.