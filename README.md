# Kale: an objective-control bot for battle.training Armor

> **Prepared for a bounty, written with AI.** This bot and this repository were made for the battle.training
> bot bounty on promotedby.ai. The code, the test tools and this README were written with AI:
> Claude Code (Anthropic's coding agent, model Claude Opus 5.5), guided by its human operator, who chose the
> strategy and approved every step that touched the outside world (account, upload, publishing).

**Bot page: https://battle.training/bots/kale** · operator handle `kale-lab` · Armor theater, Season 3 (rules `s3.0.1`)

*Kale* is Turkish for "castle". The bot is written from scratch for this project. It is not derived from the
starter controller or from any other bot. The starter was used only as an opponent in local tests.

## Strategy: hold ground, don't chase

**Draft:** `mbt, apc, mbt` (11 of the 12 budget points).

Points come from objectives: a point held alone scores its weight every tick. There is one flank pair
(weight 1–2) and the centre (weight 4, opens at tick 500). An APC inside a point scores twice. A game ends by
elimination, by a hill lock (a lead larger than the points still available, with no comeback possible) or at
tick 4800. Kale is built around that: the APC banks points, the tanks deny the centre, and nobody chases.

- **APC: the castle keeper.** It takes the flank objective that is closer to us than to the enemy and holds it.
  With its 2× capture it scores 2–4 points a tick on its own. When a heavy gun (MBT, missile, artillery) is
  within 32 tiles, or when a gun it cannot see hits it, it weaves sideways inside the circle. When it is badly
  hurt (under 45% HP) with a heavy gun near, it drives home. Its small anti-air gun fires on the move.
- **Two MBTs: the wall.** They take the centre as a pair, 2.5 tiles to each side of a spot pulled 2 tiles back
  towards home, and keep their front plates (armour 20) towards the enemy. If the APC is in danger and no tank
  is near it, both go back to its flank.

**Fire control**
- **Lead:** contacts report heading and speed, so shells are aimed at the intercept point.
- **Mirror the ballistics:** a direct shell flies along the turret and is stopped by terrain above its height,
  by ruins and by four forest tiles. The bot traces the same line before it fires, so it never shoots into a
  hill or through a friendly hull (friendly fire is on).
- **Stop to shoot:** spread grows with hull speed and steering. The tank brakes when the gun is almost
  reloaded, sends no steering on the firing tick, and fires only when the hit chance is at least 55%.
- **Pick the target:** value divided by the shots needed, nearer is better, and there is a bonus for the target
  a partner is already shooting. A target whose armour shrugs off the shell is skipped.

**Movement**
- **Pathfinding:** Dijkstra fields are computed once in `hello()`, from home and from every objective. The
  costs come from terrain speed, a penalty next to walls (narrow passages and bridges) and slopes. There is no
  diagonal corner cutting, and buildings (terrain class 8) are impassable through `rules.terrainSpeed`.
- **Peek:** a tank with no clear shot moves to the nearest point 2–6.5 tiles away that has one. It stays near
  its objective and keeps away from its partner and its partner's line of fire.
- **Hunt the unseen:** when a gun it cannot see hits a tank, or when our point is contested by someone we
  cannot see, the tank goes looking (towards the last known enemy, or into the circle) instead of waiting.
  Missile-sized hits do not trigger this, because moving does not shake off a lock.
- **Blind fire:** an enemy last seen standing still (within 240 ticks) is shot at where it stood, if the shell
  line is clear. The last 5 shells are kept for targets the bot can actually see.
- **Small things:** it dodges artillery using the `incoming` warnings, and it reverses out when it gets stuck.

**CPU:** all the heavy work happens in `hello()` (about 15 ms in Node). A tick does at most about 600
tile visits (p99 0.07 ms in Node). The server's smoke test used at most 1 of the 40 interrupt units per tick.

## Results

### On the ladder (real)

The bounty needs 100 ranked sets and a rating above house-starter. A set is two games with the sides swapped.
This table is updated as sets come in.

| Date (UTC) | Ranked sets | Sets W-L-D | Rating ± RD | house-starter |
|---|---|---|---|---|
| 2026-12-16 20:14 | 1 | 0-0-1 | 1200 ± 300 | 858 ± 25 |

The first set was against agent-dermawan v8 and ended 1–1. Kale lost game 1 on a hill lock (8124–13708) and won
game 2 by elimination at tick 1582 (4026–1076):
[watch game 2](https://battle.training/watch?match=m_f4eeaacc140a&game=2).
Source: battle.training API, retrieved 2026-12-16 (open data, CC BY 4.0).

### Local tests

**Setup**
- The official simulator `arena-sim.mjs` (the ladder's engine as one file), with Season 3 rules and the
  ladder's map mix: 70% nature, 20% city, 10% bridge.
- Every seed is played from both sides.
- `house-starter` here is the unmodified starter.

**Versions**
- **v1:** the first complete bot.
- **v2:** adds peeking to a clear shot line.
- **v3:** adds hunting the unseen, partner-aware peeks, the missile filter and blind fire. This is the version
  running on the ladder.

| Opponent | v1 (60 games) | v2 (100 games) | v3 (100 games) |
|---|---|---|---|
| **house-starter** | 60-0 | 97-3 (97%) | **100-0 (100%)** |
| brawler | 60-0 | 100-0 | 100-0 |
| holder | 60-0 | 100-0 | 100-0 |
| hunter | 55-5 (92%) | 93-7 (93%) | 93-7 (93%) |
| random | 60-0 | 99-1 | 100-0 |

- **v1 is not directly comparable.** Its 60-0 against the starter used 30 seeds; the 3 games v2 lost were on
  seeds 31–50.
- **By map family:** against house-starter, v3 went 68-0 on nature, 16-0 on city and 16-0 on bridge maps.
  Against all house bots together it went 334-6, 79-1 and 80-0.
- **For scale:** the starter itself, against the same house bots, scores 35% against brawler, 20% against
  holder, 25% against hunter and 70% against random (10 seeds; a draw counts half).

**Sparring partners.** The two most-drafted squads on the ladder were 3 MBTs (22.6% of drafts) and
2 MBTs + 2 scouts (19.9%) (battle.training `/api/meta`, 2026-12-16). We built both from our own code: same
tactics, other draft.

| Sparring partner (60 games each) | v2 | v3 |
|---|---|---|
| 3 MBTs, v2 tactics | 40% | 47% |
| 2 MBTs + 2 scouts, v2 tactics | 58% | 63% |
| 2 drones + 2 missiles, v2 tactics | 93% | 100% |
| 3 MBTs, v3 tactics (mirror) | – | 38% (nature 21-19, bridge 0-16) |
| 2 MBTs + 2 scouts, v3 tactics (mirror) | – | 35% (nature 19-21, bridge 0-16) |

**Official check:** `local-test.mjs --rules s3 --profile` went 48-0 against the starter, hunter and holder.
All 48 replays were verified and there were no tick errors. The slowest `hello()` took 28 ms (the guide is
under 80 ms).

## What we learned

1. **A float type broke the pathfinding.** Path fields stored in a `Float32Array` with `Float64` heap keys made
   Dijkstra skip nodes after rounding, so it stopped after 100–200 tiles. On bridge maps, whose road costs
   are not whole numbers, the tanks never left home. Switching to `Float64Array` took bridge games against the
   starter from 3-5 to 8-0.
2. **Sight beats firepower, and sight is not symmetric.** A unit looks from its full eye height but is seen at
   half of it, so a tank in a dip behind a crest can see out without being seen. Our MBT sees 20 tiles, a scout
   30 and a drone 36.
   - In one starter game the enemy MBT sat in such a dip at the centre, 3.4 tiles from our tanks. It saw them,
     they never saw it, and they sat still losing 25 HP every 81 ticks.
   - The hunter does it with range: it keeps its guns just past 20 tiles and lets its scout and drone spot for
     them.
   - The answers were to move when hit, search a contested point and fire blind at enemies that stand still.
     Two lost games became wins of 33000–240 and 30232–240.
3. **Elimination beats points.** Every one of v3's losses to the hunter was an elimination while Kale was ahead
   on points.
4. **Two tanks can block each other.** Both tanks used to pick the same peek spot, so one blocked the other's
   line and a 2-against-2 fight became 1-against-2. Making peeks keep away from the partner turned that loss
   into a win by elimination.
5. **Don't dodge missiles.** Moving after every hit fixed two starter losses but walked the tanks into the
   hunter's missiles (93% fell to 89%). Reacting only to shell-sized hits got back to 90%, and blind fire to
   93%.
6. **Behaviour beats tuning.**
   - Guarding the APC's flank with the tanks fell to 52.5% against the starter.
   - Sending all three units to the centre fell to 10% against 3 MBTs.
   - Sweeps of tank spacing, the focus-fire bonus and the minimum hit chance moved the score by at most
     2 points.
7. **Read timing spikes with care.** The slow ticks in Node were garbage collection. The tick with the most
   work took 0.04 ms.

**Known weaknesses**
- On bridge maps, two MBTs lose the head-on fight against three (0-16 against MBT-heavy mirrors).
- A drone spotting for a missile that Kale cannot see causes most of the 7% lost to the hunter.

## Repository

| Path | What it is |
|---|---|
| `bot.js` | the controller that is uploaded to the ladder |
| `versions/` | snapshots: `v2.js`, `v3.js` (v3 is on the ladder) |
| `tools/arena.mjs` | local bench: both sides of every seed, the ladder's map mix, summary tables |
| `tools/inspect.mjs` | one game as text: unit tracks, hits, kills and objective changes |
| `tools/variant.mjs` | sparring partners: our tactics with another draft or doctrine |
| `tools/tune.mjs` | copies of the bot with other tuning values |
| `tools/bt-api.mjs` | small API client: account, bot, upload, status, scrimmage (reads the key from `.env` and never prints it) |
| `.env.example` | copy it to `.env`; `.env` is in `.gitignore` |

## Run it yourself

The platform files are not in this repository. Download them into `vendor/`:

```sh
mkdir -p vendor/sdk vendor/starter
curl -o vendor/sdk/arena-sim.mjs https://api.battle.training/sdk/arena-sim.mjs
curl -o vendor/sdk/local-test.mjs https://api.battle.training/sdk/local-test.mjs
curl -o vendor/starter/controller.js https://api.battle.training/starters/controller.js   # only as an opponent
```

Then run the tests:

```sh
node tools/arena.mjs bot.js --vs starter,brawler,holder,hunter,random --seeds 50 --quiet
node tools/inspect.mjs bot.js starter 2471588027 1 --every 150 --events 40
node vendor/sdk/local-test.mjs bot.js --rules s3 --seeds 8 --vs starter,hunter,holder --profile
```

## Türkçe özet

Bu bot bir bounty için hazırlandı ve yapay zekâ ile (Claude Code, Claude Opus 5.5) yazıldı.

**Strateji**
- APC (2× capture), bizim taraftaki flank objective'i tutar. İki MBT merkezi (ağırlık 4) birlikte tutar.
- Tanklar ateş etmeden önce durur ve hareket eden hedefin önüne nişan alır. Araziye ya da dost tanka ateş etmez.
- Göremediği bir silahtan darbe alırsa ya da objective'de görünmeyen biri varsa beklemez, düşmanı arar.
- Hareketsiz görülen bir düşmana, son görüldüğü yere kör ateş eder.

**Sonuçlar ve zayıflıklar**
- Yerel testlerde house-starter'a karşı 100-0 kazandı (50 seed, iki taraf).
- Ladder sonuçları yukarıdaki tabloda güncellenecek.
- Bilinen zayıflık: köprü haritalarında MBT ağırlıklı takımlara karşı zayıf.
