---
'@kumiai/hub-client': patch
'@kumiai/hub-protocol': patch
'@kumiai/hub-server': patch
---

Use @enkaku/http-fetch ^0.23.4 for bounded HTTP response decoding. HubClient forwards
maxResponseBytes and maxEventBytes (each defaults to 16 MiB) and preserves fetch injection.
Enkaku validates UTF-8, refuses redirects by default, and rejects unreadable responses.

Export MAX_TOPIC_PAGE_SIZE (500) for topic request and response schemas and server defaults.
The server applies that limit when omitted and rejects larger limits through request validation,
so both memory and SQL stores return bounded pages over the wire. Key-package response arrays
are capped at 10, matching the request maximum.

Validate every HubClient request result and receive channel result against hub-protocol schemas;
reject invalid results and error invalid receive streams with the exported HubProtocolError.
It carries the procedure and validation issues without payload values, allowing hosts to recover
promptly. Retain call metadata and channel controls.
Correct the SSE byte-budget witness and remove the redundant upstream redirect-default test.
