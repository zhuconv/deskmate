// The copied OpenBitFun components read every color and size from one token record.
import { colorScheme } from "nsh";
import type { UiAppearance } from "./obf/appearance";
import { designTokens } from "./obf/designTokens";

/** OpenBitFun's light or dark token set, following the system's appearance. */
export function appearance(): UiAppearance {
  const paint = designTokens[colorScheme() === "dark" ? "dark" : "light"];
  return {
    tokens: {
      ...designTokens.componentTokens,
      ...paint.skinPaintDefaults,
      ...paint.componentPaint,
      "radius.md": String(designTokens.metrics.radius.md),
      "radius.lg": String(designTokens.metrics.radius.lg),
    },
    fontFamily: designTokens.fonts.sans,
    monospace: designTokens.fonts.mono,
  };
}
