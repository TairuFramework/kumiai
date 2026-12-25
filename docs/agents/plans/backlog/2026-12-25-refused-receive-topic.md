# A refused receive topic is not always noticed

**Priority:** backlog (reliability).

A hub can permanently refuse a topic (`TOPIC_DENIED`, `RETENTION_EXCEEDED`). A hub tunnel with
`reconnectTimeoutMs` fails when this happens after a reconnect. Three cases stay open:

- A tunnel does not notice that its first subscription was refused. Its reads keep waiting.
- A tunnel without `reconnectTimeoutMs` does not listen to hub events, so it does not notice a
  refusal after a reconnect either.
- A peer-scoped hub view still counts a refused topic as subscribed, so a new tunnel on the same
  view does not subscribe again.

## Why the simple fix failed

Failing the tunnel and clearing the view's entry was tried and taken out again.

- The hub client counts registrations per topic, not per tunnel. A tunnel whose own registration was
  refused has nothing to release. When it unsubscribed anyway, it released the registration of
  another tunnel on the topic.
- The hub client tells its listeners about the refusal first and drops the topic after that. A
  subscription made inside the listener is dropped too.
- When the view admitted a second subscription while the first was still being retried, both
  succeeded. One release then left the topic subscribed.

## Direction

Give each tunnel its own registration (`ownerSignal` already does this for other callers), and drop
the topic before the listeners are told. Then a tunnel can release only what it holds, and a view can
subscribe again safely. Test with a real hub client and relay, with two tunnels on one topic.
