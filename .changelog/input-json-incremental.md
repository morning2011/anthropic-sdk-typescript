perf(stream): process tool parameter snapshots incrementally

Subscribing to `inputJson` no longer re-tokenizes and re-parses the whole
accumulated tool parameter JSON on every delta. Both `MessageStream` and
`BetaMessageStream` now maintain an incremental partial-JSON view per tool
block: each delivered snapshot is still deep-equal to a one-shot
`partialParse` of the prefix at that moment, and delivered snapshots are
stable against later chunks. Finely chunked (1-8 characters) 128KB mixed
parameters now process in well under a second instead of approaching a
minute, and cost stays linear in the input size.

When no `inputJson` listener is registered, tool input remains lazily parsed
once at `content_block_stop` through the same memoized getter as before, and
invalid parameter JSON keeps the existing error timing and error delivery
for each stream.
