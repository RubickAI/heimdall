# Frontend-specific conventions

These checks are added on top of the shared conventions when reviewing a
frontend repository.

## Client security (treat exploitable issues as blockers)

- **Secrets in the client bundle** — API keys, tokens, or credentials hardcoded or
  imported into frontend code. Anything shipped to the browser is public. Only
  *publishable*/public keys belong here; private keys must stay server-side.
- **XSS** — rendering unsanitized user/server content as HTML
  (`dangerouslySetInnerHTML`, `innerHTML`, `v-html`, direct DOM injection).
- **Unauthenticated / over-privileged calls** — calling internal/admin APIs from the
  client, or trusting client-side checks for authorization (auth must be enforced
  server-side; client checks are UX only).
- **Sensitive data in client state/storage** — tokens or PII in `localStorage`/URL
  query params where they can leak.

## Correctness & UX

- **Missing loading / error / empty states** for async calls — silent failures or
  infinite spinners.
- **Unhandled promise rejections** from fetch/axios calls.
- **Stale closures / missing effect dependencies** (React) or reactivity pitfalls
  that cause wrong or stale UI.

## Performance

**Same no-compromise bar as the shared conventions — the frontend is not exempt.**
Flag these as **major**, and **blocker** when they hit on every render/keystroke or
scale with list/data size. Always give the concrete fix (memoize/`useMemo`,
debounce/throttle, batch the request, virtualize the list, code-split/lazy-import,
restructure the data into a lookup map).

- **Calls in render / on every keystroke** — API or expensive work triggered without
  debounce/throttle or memoization.
- **Fetching in loops or per-list-item** instead of one batched request.
- **Unbounded lists** rendered without virtualization/pagination; large payloads
  pulled into the client.
- **Wrong data structure in the render path** — `.find()`/`.includes()`/`.filter()`
  inside a map over a large list where a precomputed `Map`/`Set` would be O(1).
- Obvious bundle bloat — importing a whole heavy library for one helper.
