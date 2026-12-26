---
"@kumiai/broadcast": patch
"@kumiai/hub-protocol": patch
"@kumiai/hub-tunnel": patch
"@kumiai/rpc": patch
---

Check the shape of received frames. `decodeFrame` of `@kumiai/broadcast` refuses a frame that is not an object with a payload that has a type, the same way as a frame of another version: the transport drops and acknowledges it. A responder reads only control data that is a request or a reply, and answers only the procedures in its `requestHandlers`.

A retained app frame that is not an event is passed over, and the frames behind it are read in the same pass.

`openWakeHint` throws `Malformed wake hint` for anything that is not a hint object. Decode errors of frames, envelopes, wake hints and commit companions carry fixed messages and no text of the input.
