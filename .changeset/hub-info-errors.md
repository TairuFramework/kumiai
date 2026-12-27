---
"@kumiai/hub-client": patch
---

`fetchHubInfo` rejects with an error code for every bad answer. `KM08 HUB_INFO_UNAVAILABLE` means that the hub answered with a server error, 408 or 429, so the request can be tried again. `KM02 HUB_INFO_INVALID` means that the answer cannot be used: any other error status, invalid JSON, an unexpected shape or a redirect away from HTTPS. Both were plain errors before.
