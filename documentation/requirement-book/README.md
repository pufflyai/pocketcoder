# Requirement book

[book.json](book.json) describes the PocketCoder we are building: an opinionated workspace manager for agents and workloads. It is the target state, not a description of the current code. Read **RB1 — Mission and product boundaries** before making product decisions.

Agent sessions run on Rivet. Linux workloads run on E2B. macOS and Windows workloads run in disposable virtual machines. The template determines the runtime.

Each rule has a stable reference (for example `RB 3.A.2`), a chapter, a detail level from L0 to L3, a statement, a status, related and governing references, and acceptance conditions.

- `accepted` rules are agreed direction. They do not mean the feature exists today.
- `proposed` rules are open decisions. Do not build against them until a person accepts them.

Tickets that move the product toward this book should name the rules they serve. Work that serves no rule needs a decision before it starts. Keep procedures in guides, API usage in references and decision reasons in ADRs; link them to the rules instead of copying the rules.

The format is the one the Prompt Studio Requirement Book extension reads. You can also read the JSON directly. Edit it on a working branch and keep references stable: a removed rule moves its reference to `retired`.
