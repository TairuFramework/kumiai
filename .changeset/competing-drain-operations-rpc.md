---
'@kumiai/rpc': minor
---

Enable independent source and control drain operations in the 0.14 band. Kubun hosts can run source retirement alongside control admission: focus only changes visible detail, while selecting a replacement in the same slot retires its previous operation. Captured tokens, retries, leases and give-up decisions remain bound to their operation. Eligible operations take bounded turns in a fair queue and share ciphertext charges and request capacity. Failed operations remain available for explicit recovery only until their owning slot is replaced or adopted; disposal clears every operation.
