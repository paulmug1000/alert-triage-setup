import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

test("Cat287.1: PushedDateText uses separate isPinned state and guards touch vs synthetic hover/focus events", () => {
  const src = fs.readFileSync(
    path.resolve(process.cwd(), "components/PushedDateIndicator.jsx"),
    "utf8"
  );

  // Separate pinned state instead of toggling directly on `open` inside click handler
  assert.match(src, /const \[isPinned, setIsPinned\] = useState\(false\);/);
  assert.match(src, /if \(isPinned\)\s*\{\s*closeAll\(\);/);
  assert.doesNotMatch(src, /if \(open\)\s*\{\s*hide\(\);/);

  // Records touch interactions and covers coarse pointers
  assert.match(src, /onPointerDown=\{handlePointerDownTrigger\}/);
  assert.match(src, /onTouchStart=\{handleTouchStartTrigger\}/);
  assert.match(src, /window\.matchMedia\("\(hover: none\), \(pointer: coarse\)"\)/);

  // Guards synthetic hover/focus events and preserves pinned tooltip on blur/mouseleave
  assert.match(src, /const handleMouseEnter = \(\) => \{\s*if \(isTouchLikeInteraction\(\)\) return;\s*show\(\);/);
  assert.match(src, /const handleMouseLeave = \(\) => \{\s*if \(isPinned \|\| isTouchLikeInteraction\(\)\) return;\s*closeAll\(\);/);
  assert.match(src, /const handleFocus = \(\) => \{\s*if \(isTouchLikeInteraction\(\)\) return;\s*show\(\);/);
  assert.match(src, /const handleBlur = \(\) => \{\s*if \(isPinned\) return;\s*closeAll\(\);/);

  // Stops propagation on touch tap so ancestor mobile cards do not open modals
  assert.match(src, /if \(isTouchLikeInteraction\(\)\)\s*\{\s*e\.preventDefault\(\);\s*e\.stopPropagation\(\);/);
});

test("Cat287.2: PushedDateText dismisses on outside pointerdown (capture) and Escape, and repositions on scroll", () => {
  const src = fs.readFileSync(
    path.resolve(process.cwd(), "components/PushedDateIndicator.jsx"),
    "utf8"
  );

  assert.match(src, /window\.addEventListener\("pointerdown", handlePointerDown, true\)/);
  assert.match(src, /tooltipRef\.current && tooltipRef\.current\.contains\(e\.target\)/);
  assert.match(src, /window\.addEventListener\("keydown", handleKeyDown\)/);
  assert.match(src, /if \(e\.key === "Escape"\) closeAll\(\);/);

  // Repositions while trigger remains in viewport rather than unconditionally closing on micro-scroll
  assert.match(src, /const updated = computeCoords\(\);\s*if \(updated\) setCoords\(updated\);/);
  assert.match(src, /pointerEvents: isPinned \? "auto" : "none"/);
  assert.match(src, /ref=\{tooltipRef\}/);
});
