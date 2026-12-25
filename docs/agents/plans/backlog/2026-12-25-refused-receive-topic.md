# A tunnel does not notice a refused receive topic

**Priority:** backlog (reliability). It needs its own design.

A hub can permanently refuse a topic (`TOPIC_DENIED`, `RETENTION_EXCEEDED`). A hub tunnel does not
notice this, neither for its first subscription nor after a reconnect. Its reads keep waiting until
an idle timeout, or without end when none is set. A peer-scoped hub view still counts the topic as
subscribed, so a new tunnel on the same view does not subscribe again.

Failing the tunnel on the `subscriptionFailed` status was tried and taken out again, because it
created new reliability problems.

## Conditions for a design

- **Registrations are counted per topic, not per tunnel.** A refused tunnel that unsubscribes can
  release the registration of another tunnel on the topic.
- **The relay can keep a registration that the client has forgotten.** When the hub refuses to renew
  a subscription, the relay still holds the earlier one. If the tunnel then does not unsubscribe,
  messages keep collecting for it.
- **An interrupted subscribe can succeed after the refusal.** The hub client retries it, and nobody
  releases that registration once the tunnel is gone.
- **The hub client tells its listeners first and drops the topic after that.** A subscription made
  inside the listener is dropped too.
- **A view must not admit a second subscribe while the first is still retried.** Both can succeed,
  and one release then leaves the topic subscribed.
- **An encrypted write in progress can reach the relay after the session end.** The caller has
  already received the refusal, and the message arrives behind the frame that ends the session.
- **An error that the client itself throws while it prepares a subscribe can look like a refusal by
  the hub.** The client treats such a failure as recoverable, so a tunnel must be able to tell the two
  apart.

## Direction

Give each tunnel its own registration (`ownerSignal` already does this for other callers), so that it
can release only what it holds. Let the status event say who refused. Test with a real hub client and
relay: two tunnels on one topic, an interrupted subscribe, an encrypted write in progress, and what
the relay still holds after disposal.
