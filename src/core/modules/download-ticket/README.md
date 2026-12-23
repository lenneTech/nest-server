# Download tickets

A one-time download link: a signed-in user asks for a link, the link works **once**, for **15 minutes**, without a
session. That is what a browser download needs (an `<a href>` or `window.location` sends no `Authorization` header),
and a link an AI client shows in its chat (an MCP tool answers with a URL the user clicks).

The content is built when the link is **redeemed**, not when it is issued: a producer the project registered runs then,
as the link's user, in the link's tenant — both checked again. A PDF rendered by a headless browser or an archive is
therefore only built for a link somebody opens.

## Switching it on

```typescript
// config.env.ts
downloadTickets: {},                              // the defaults below
downloadTickets: { ttlMinutes: 5, path: 'files/once' },
```

Absent `downloadTickets`: no model, no table, no route. `{ enabled: false }` pre-configures.

## Using it

Register a producer once, then issue links for it from any route, resolver, AI tool or MCP tool after the caller's own
rights check:

```typescript
@Injectable()
export class OfferDownloads implements OnModuleInit {
  constructor(
    private readonly downloadTickets: CoreDownloadTicketService,
    private readonly offerService: OfferService,
  ) {}

  onModuleInit() {
    this.downloadTickets.registerProducer<{ offerId: string }>('offer-pdf', async ({ payload, serviceOptions }) => {
      const offer = await this.offerService.get(payload.offerId, serviceOptions); // the user's rights apply
      if (!offer) {
        return null; // 404
      }
      return {
        body: await this.offerService.renderPdf(offer),
        contentType: 'application/pdf',
        filename: `${offer.title}.pdf`,
      };
    });
  }

  async link(offerId: string) {
    // In a request: user and validated tenant come from the request context
    const { url, path, expiresAt } = await this.downloadTickets.issue('offer-pdf', { offerId });
    return { expiresAt, url: url ?? path };
  }
}
```

A producer answers `{ body, filename, contentType?, size? }`. `body` is a `Buffer`, a string, a `Readable`, a stream of
another implementation (`readable-stream`, as archiver's ZIP stream, since 12.19.3) or a `StreamableFile`; a stream is
piped and released when the client goes, without an error (`signal` in the context fires then). `null` answers 404. A thrown
`HttpException` answers its status; any thrown error **gives the link back**, so the same link may be tried again until
it expires.

The context carries `payload`, `user` (loaded again, current roles, no secrets, `hasRole()`), `serviceOptions`
(`{ currentUser: user }` for `CrudService` calls), `tenantId` / `tenantRole` (or `tenantIds`, see below), `signal` and
`ticket` (`id`, `producer`, `createdAt`, `expiresAt`). The producer runs inside a request context with that user and
tenant, so the Mongoose plugins, the SQL row-level security and the tenant filter decide as for a request of the user.

## The tenant of a link

A link keeps the tenant scope of the request that issued it, and a redeem never reaches further — the scope is checked
again with the user's current memberships:

| The issuing request had                                                                                    | The redeem runs with                                                               |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| a tenant (header, validated by the tenant guard)                                                           | that tenant, while an active membership (or the administrator bypass) reaches it   |
| the user's memberships (a route without `@Roles()`, no header)                                             | those memberships that are still active; none left → 404                           |
| the administrator bypass (no header)                                                                       | the bypass, while the user still holds it                                          |
| no tenant context (an `S_USER` route without header, an MCP client bound to "no tenant", `tenantId: null`) | no tenant context: tenant-scoped data is refused by the tenant plugin's safety net |

Pass `{ tenantId }` to `issue()` to bind a tenant explicitly; it is checked at redeem like any other.

`issue(producer, payload?, { ttlMinutes?, user?, tenantId? })` answers `{ token, path, url, expiresAt, id }`. `path` is
the redeem route as Nest registered it (global prefix and URI version included); `url` is `path` on the origin of
`baseUrl`, absent without one. The payload must be JSON, at most 64 KB.

## What keeps a link narrow

| Rule                                                                                                  | Why                                                                                        |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 256-bit token, only its SHA-256 is stored                                                             | a reader of the table gets no live link                                                    |
| Claimed with one atomic statement (`usedAt: null`, `expiresAt > now`)                                 | of two requests exactly one gets it; an expired link the database still holds is refused   |
| The user is loaded again at redeem; a deleted user, or `mayRedeem()` answering `false`, ends the link | roles revoked in the meantime apply; a project's own account lock goes into `mayRedeem()`  |
| The tenant scope of the issuing request is kept and checked again, never widened                      | a removed membership or a deactivated tenant ends the link; `purgeTenantData()` deletes it |
| A request authenticated by an API token cannot issue a link (403 `#LTNS_0505`), whatever `user` names | the link would run with the user's full rights, which the token does not carry             |
| One answer for unknown, used, expired or no longer authorized: 404 `#LTNS_0504`                       | the link tells nobody anything about itself                                                |
| A session of another user that comes along with the redeem does not count                             | the producer always runs as the link's user                                                |
| `HEAD` answers 405 and leaves the link alone                                                          | Express would run the GET handler, and a link checker would use the link up                |
| `Content-Disposition: attachment`, `Cache-Control: no-store`, `nosniff`, `CSP: sandbox`               | the browser saves the file and never renders it; no cache keeps it                         |

**A link that is opened is used up.** A link preview, a mail scanner or a chat client that fetches it first takes it.
Hand links to the user directly (a response, a tool result), never by mail; for a link that travels further, issue a
new one per request.

## The route

`GET /<path>/<token>` (default `/downloads/<token>`), public (`S_EVERYONE`, `@SkipTenantCheck()`), refused for API
tokens like every route without `@ApiTokenScopes()`.

### The page for an invalid link (12.20.0)

A person who opens an unknown, used, expired or no longer authorized link in the browser gets a small HTML page ("Link
nicht mehr gültig" / "Link no longer valid") instead of the JSON 404 `#LTNS_0504`. It is shown only when the request
prefers `text/html` over JSON, which a browser opening a link does; `fetch()`, curl and apps send `Accept: */*` and keep
the JSON. The status stays 404 and the page is the same for every refusal, so it tells nobody more than the JSON does.
It is never cached, cannot be framed and loads nothing (CSP `default-src 'none'`); every text is escaped.

The language follows `Accept-Language`. German and English are built in; `invalidLinkPage.texts` replaces texts per
language and adds languages, `defaultLocale` answers a request whose language the page does not have:

```typescript
downloadTickets: {
  invalidLinkPage: {
    defaultLocale: 'de',
    styles: 'body { font-family: "Inter", sans-serif } h1 { color: #0b5cad }',
    texts: {
      de: { hint: 'Bitte fordern Sie den Download im Portal neu an.' }, // only what changes
      fr: { hint: 'Demandez à nouveau le téléchargement.', message: 'Ce lien ne fonctionne plus.', title: 'Lien expiré' },
    },
  },
},
```

`invalidLinkPage: false` keeps the JSON. A value it cannot read (a number as text, an unknown key, a tag like `german`)
is ignored with a warning at boot and never stops a download.

A page of your own — a template, your branding, a link back to the app — goes into a controller (see Extending):

```typescript
@Controller('downloads')
export class DownloadTicketController extends CoreDownloadTicketController {
  constructor(
    service: CoreDownloadTicketService,
    private readonly templates: TemplateService,
  ) {
    super(service);
  }

  protected override async sendInvalidLinkPage(req: Request, res: Response): Promise<void> {
    const locale = this.invalidLinkPageLocale(req); // 'de', 'en' or a language from texts
    const html = await this.templates.renderTemplate('download-expired', { locale });
    res.status(404).set({ 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8' }).send(html);
  }
}
```

Keep the 404, `Cache-Control: no-store` and one page for every refusal. `answersWithInvalidLinkPage(error, req)` decides
whether the page is answered at all.

## Storage

The framework model `CoreDownloadTicket` — collection `downloadTickets` on MongoDB, table `download_tickets` on SQL —
follows `database` like every other model. `expiresAt` is a TTL index on MongoDB and the expiry sweep on SQL; a redeemed
link is deleted at once.

## Configuration

| Key               | Default       |                                                                                                           |
| ----------------- | ------------- | --------------------------------------------------------------------------------------------------------- |
| `ttlMinutes`      | `15`          | lifetime of a link; at most `maxTtlMinutes`                                                               |
| `maxTtlMinutes`   | `1440`        | the longest lifetime `issue(…, { ttlMinutes })` may ask for                                               |
| `path`            | `'downloads'` | route prefix of the redeem route, below the global prefix                                                 |
| `invalidLinkPage` | `true`        | HTML page for an invalid link (browsers only): `false`, or `{ texts, defaultLocale, styles }` — see above |

An invalid lifetime (0, negative, not a number) falls back to its default, never to "unlimited".

## Extending

`CoreModule.forRoot(env, { downloadTickets: { service, controller } })` — `service` extends `CoreDownloadTicketService`
(`mayRedeem(user, ticket)` for an account lock, `loadUser(id)` for another user store, `ticketUrl(path)` behind a proxy
that strips a path prefix), `controller` extends `CoreDownloadTicketController` (`send()` for other response headers,
`sendInvalidLinkPage()` for a page of your own).

## Tests

`tests/unit/download-ticket.spec.ts` (issue, single use, expiry, user and tenant at redeem, API tokens, release on
failure), `tests/unit/download-ticket-page.spec.ts` (the page: configuration, escaping, which client gets it, languages)
and `tests/download-ticket.e2e-spec.ts` (the assembled stack on MongoDB and PostgreSQL: the public route, its
headers, `HEAD`, another session, a removed membership, a purged tenant).