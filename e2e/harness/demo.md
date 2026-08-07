# Seaside Rumble — Design Doc (draft)

A 2–4 player deck-building game about rival seaside towns
competing to build the best boardwalk. This is a draft for
review — comment on anything.

## The pitch

Each player runs a beachfront town with three resources:
**sand**, **wood**, and **shells**. Every turn you draw five
cards, play as many as you want, and use their effects to
grow your boardwalk one pier at a time. The game ends when
the boardwalk reaches the lighthouse at the far end of the
beach, or when the tide turns at the end of round 12.

The core tension is that **the boardwalk is shared** — every
player builds on the same stretch of sand. You are racing
your opponents, but you are also building the thing they get
to walk on. Sabotage is expensive and rare, which keeps the
table friendly.

## Rules I am unsure about

- **Scoring at the end**: I like the idea that whoever owns
  the *most stalls* wins, not whoever reached the lighthouse
  first. But that might make the last two rounds feel
  pointless if someone is far ahead. Should first-to-lighthouse
  just win?
- **Shell economy**: shells come from a shared tide pool that
  refills every round. Do shells need a sink other than
  buying stalls? Right now they are only a gate for upgrades,
  and I worry they will hoard.
- **Player count**: 4 players on one boardwalk might be too
  crowded with stalls. The current tile budget assumes 3.

## The turn (one paragraph, needs tightening)

At the start of your turn draw up to five cards. You may play
any number of cards from your hand, paying their costs with
sand and wood, and each card either adds a stall to the
boardwalk, moves your clam token along it, or triggers a
shell effect from the tide pool. When you are done, discard
your hand, refresh the tide pool if it is empty, and pass.
The first player to reach the lighthouse claims it and the
game enters its final round.

## Card list (first 12, subject to change)

| Card | Cost | Effect |
| --- | --- | --- |
| Boardwalk Plank | 1 sand | Add 1 stall |
| Shell Stall | 2 sand | Add 2 stalls |
| Lifeguard | 1 wood | Move clam 2 spaces |
| Clam Cart | 2 shells | Move clam 1 space, draw a card |
| Tide Pool Net | 3 shells | Take 2 shells from the pool |
| Sun Hat | 1 sand | Draw a card |
| Crab Crossing | 2 wood | Swap two adjacent stalls |
| Ice Cream Truck | 4 shells | Score 3 bonus points |
| Seagull Swarm | 1 shell | Skip an opponent's next stall |
| Umbrella | 1 sand | Protect one of your stalls |
| Beach Ball | 0 | Move clam 1 space |
| Sandcastle | 3 wood | Gain 5 sand next turn |

## Things I have not decided yet

1. Whether stalls can be placed on top of existing ones.
2. What happens when the tide pool runs out mid-round.
3. Whether there is a turn limit or just the tide.
4. The name. "Seaside Rumble" is a placeholder and I do not
   love it.
5. Whether the lighthouse should be a card, a tile, or just
   the end of the track.

## Questions for you

- Does the shared-boardwalk idea read clearly from the pitch,
  or does it need an example?
- Is the card list too long for a first draft?
- What should the game be called?

## Retro notes (imported)

- **200 rows: 112 Architecture, 45 Platform, 30 Tooling, 13 API.** Platform rows
  are browser/CSS/Rust facts the engine absorbs — not removable. Most Architecture
  rows are deliberate design trades (flat scene, client measures, server-authoritative
  diffs) — documentation, not defects. The interesting set is the ones whose lever is
  a *renderer behaviour* or an *unbuilt named lever*, because those are the ones
  "the engine could be made more intuitive" actually moves.
