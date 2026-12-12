# Shape Shift

A small puzzle game where **shape is identity**, built so that it stays fully playable when you remove color entirely.

## The same level, two modes

Colour on the left. Colour removed entirely on the right — every piece of information survives as geometry and pattern.

| Normal | Colorblind mode |
|---|---|
| ![Normal mode](shot_normal.png) | ![Colorblind mode](shot_colorblind.png) |

## The idea

Most games carry critical information in color — red is dangerous, green is safe, yellow is a hazard zone. For people with color vision deficiency that is not "less pretty", it is **information loss**. Roughly 300 million people have some form of color blindness.

Shape Shift removes the color channel and puts the meaning into **geometry** instead:

| Shape | Ability | Cost |
|---|---|---|
| Square | Push crates, hold pressure plates | Slow |
| Triangle | Smash fragile walls | Takes double damage |
| Circle | Pass through spikes and narrow gaps | Cannot push anything |

Switching takes 0.35 s of commitment, so "when to switch" is a real decision rather than a reflex.

## Running it

No build step, no dependencies, no assets:

```
open index.html
```

That is the whole thing — a single HTML file. Every wall, spike and particle is drawn by code; every sound is synthesized at runtime with the Web Audio API.

## Accessibility work

The first palette looked fine to me (red / green / orange / yellow). Then I ran the colors through color-blindness simulation matrices and measured pairwise RGB distances. Minimum separation with threshold 60:

| Vision | Min distance | Result |
|---|---|---|
| Normal | 52.0 | FAIL |
| Protanopia | 30.2 | FAIL |
| **Deuteranopia** | **26.3** | FAIL |
| Tritanopia | 40.2 | FAIL |

Out of four vision types, four failed. The worst pair was not red vs green — it was **orange vs yellow**, at 26.3 under deuteranopia.

The shipped palette separates by **lightness span** instead of hue. Final minimum distances all exceed 145 across the four vision types, and a grayscale + hatch mode was added on top.

## Testing

Rendering bugs do not show up in logic assertions, so the test suite reads pixels back:

```js
const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
const red = countColor(data, w, h, (r, g, b) => r > 180 && g < 90 && b < 90);
assert.ok(red > 5000, `spike pixels should exceed 5000, got ${red}`);
```

35 assertions in total. One of them caught a bug where every logic test passed but the spikes were never drawn — the renderer simply skipped that tile type.

### Running the suite

The tests drive a real headless browser over the Chrome DevTools Protocol — no Puppeteer, no dependencies:

```bash
npm test
```

That starts a local static server, launches headless Chrome/Edge, plays the game through every level, and shuts the browser down again. Current result:

```
================ 汇总 ================
通过 35/35
```

Two of those assertions read the framebuffer directly:

```
PASS  spikes actually rendered       red pixels = 7492 (11.7% of screen)
PASS  spikes turn dark in CB mode    dark pixels = 16781, red pixels = 0
```

The suite covers level construction, movement, the shape-switch cooldown, fragile walls, spark collection, crate pushing onto pressure plates, colourblind toggling, enemy chasing, touch controls, and a final check that nothing threw an uncaught exception anywhere.

If your browser lives somewhere unusual, point the suite at it:

```bash
SHAPE_SHIFT_BROWSER=/path/to/chrome npm test
```

## Source layout

```
index.html      the whole game, bundled into one file
game.js         game loop, rendering, input
levels.js       the 8 level definitions
test.mjs        35-assertion acceptance suite (CDP-driven)
serve.mjs       tiny static server, no dependencies
run.mjs         npm test entry point: serves, tests, exits
```

## Known limitation

All accessibility validation so far comes from simulation and computation. The game has **not** yet been playtested by players with actual color vision deficiency. That is the biggest open gap.

## License

MIT
