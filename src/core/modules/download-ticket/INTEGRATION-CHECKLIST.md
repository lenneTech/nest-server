# Download tickets — integration checklist

One-time download links (`downloadTickets`). Details: [README.md](./README.md).

## 1. Switch it on

```typescript
// config.env.ts, per environment
downloadTickets: {},
```

- [ ] `baseUrl` is set on every deployed stage — `issue()` builds the absolute `url` from its origin. Behind a proxy
      that strips a path prefix, override `ticketUrl()` in a service subclass.
- [ ] The redeem route (`/downloads/<token>`, or `downloadTickets.path`) collides with no route of the project.

## 2. Register the producers

- [ ] Inject `CoreDownloadTicketService` in a project provider and call `registerProducer(name, producer)` in its
      `onModuleInit()`. Every replica must register the same producers.
- [ ] The producer reads the thing to download through a `CrudService` with `serviceOptions` from the context, never
      through `Model.find()`: the user's rights must apply.
- [ ] It answers `null` when the thing no longer exists; it throws when building failed (the link is given back).

## 3. Issue links

- [ ] Call `issue(name, payload)` only after the caller's own rights check, from a route, resolver, AI tool or MCP tool
      of a signed-in user. The payload names the thing (an id), never data the producer should trust blindly.
- [ ] Hand the link to the user directly. Do not send it by mail: a mail scanner that opens it uses it up.
- [ ] The frontend opens the link as a plain navigation (`<a href>`, `window.location`), without `fetch()` and without
      an `Authorization` header.

## 4. Optional

- [ ] A project account lock (banned, deactivated): override `mayRedeem(user, ticket)`.
- [ ] Another user store than `User` / Better-Auth's: override `loadUser(id)`.
- [ ] Your own response headers: extend `CoreDownloadTicketController` and override `send()`; register it with
      `CoreModule.forRoot(env, { downloadTickets: { controller } })`.