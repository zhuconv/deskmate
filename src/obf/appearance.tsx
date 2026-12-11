import { Canvas, computed, Image, Path2D, Text, context, type ImageProps, type JSX, type StyleProp, type TextStyle, type ViewStyle } from "nsh";
import { iconSource, type LibraryIconName } from "./iconArtwork";

export interface UiAppearance {
  tokens: Readonly<Record<string, string | number>>;
  fontFamily: string;
  monospace: string;
  scaleText?: (size: number) => number;
  artwork?: { solidMark?: ImageProps["src"]; appIcon?: ImageProps["src"] };
}

const AppearanceContext = context<() => UiAppearance | null>(() => null);

function AppearanceProvider(props: { value: UiAppearance | null; children?: JSX.Element }) {
  // Resolve inherited appearance before installing this provider, and keep
  // the value reactive when the system scheme or app preference changes.
  const read = computed(() => props.value);
  read();
  return <AppearanceContext.Provider value={read}>{props.children}</AppearanceContext.Provider>;
}

export const UiTheme = Object.assign(() => AppearanceContext()(), { Provider: AppearanceProvider });

export function DesignSystemProvider(props: { appearance: UiAppearance; children: JSX.Element }) {
  return <UiTheme.Provider value={props.appearance}>{props.children}</UiTheme.Provider>;
}

export const ThemeRoot = DesignSystemProvider;

export function useAppearance(): UiAppearance {
  const appearance = UiTheme();
  if (!appearance) throw new Error("A UI appearance is required");
  return appearance;
}

export function token(name: string, appearance = useAppearance()): string {
  const value = appearance.tokens[name];
  if (typeof value !== "string") throw new Error(`Missing OpenBitFun design token ${name}`);
  return value;
}

export function sizeToken(name: string, appearance = useAppearance()): number {
  const value = appearance.tokens[name];
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const length = Number.parseFloat(value);
    if (Number.isFinite(length)) return value.endsWith("rem") ? length * 16 : length;
  }
  throw new Error(`Missing OpenBitFun dimension token ${name}`);
}

export const space = (step: number) => sizeToken(`space.${step}`);

export function textRecipe(role: string, leading = `${role}.lineHeight`): TextStyle {
  const { fontFamily, scaleText } = useAppearance();
  const base = sizeToken(`${role}.fontSize`);
  const fontSize = scaleText?.(base) ?? base;
  return { fontFamily, fontSize, lineHeight: Math.round(fontSize * sizeToken(leading)),
    fontWeight: String(sizeToken(`${role}.fontWeight`)) as TextStyle["fontWeight"],
    letterSpacing: fontSize * sizeToken(`${role}.letterSpacing`) };
}

export function focusPaint(offset = sizeToken("focus.offset")): ViewStyle {
  return { outlineColor: token("color.focus.ring"), outlineWidth: sizeToken("focus.width"), outlineOffset: offset };
}

export type Tone = "default" | "secondary" | "muted" | "accent" | "success" | "warning" | "danger" | "info";

export const ink: Record<Tone, string> = {
  default: "color.content.primary",
  secondary: "color.content.secondary",
  muted: "color.content.muted",
  accent: "color.accent.default",
  success: "color.status.success.content",
  warning: "color.status.warning.content",
  danger: "color.status.danger.content",
  info: "color.status.info.content",
};

export function TextLabel(props: {
  children?: JSX.Element;
  tone?: Tone;
  size?: number;
  lineHeight?: number;
  weight?: TextStyle["fontWeight"];
  heading?: number;
  mono?: boolean;
  style?: StyleProp<TextStyle>;
  testID?: string;
}) {
  return (
    <Text testID={props.testID} role={props.heading ? "header" : undefined} accessibilityLevel={props.heading}
      style={[{
        fontFamily: props.mono ? useAppearance().monospace : useAppearance().fontFamily,
        color: token(ink[props.tone ?? "default"]), fontSize: props.size ?? 14, fontWeight: props.weight ?? "400",
        lineHeight: props.lineHeight ?? (props.size ?? 14) * 1.5,
        flexShrink: 0, userSelect: "text",
      }, props.style]}>
      {props.children}
    </Text>
  );
}

export type GlyphArtwork = readonly string[] | LibraryIconName;

const paths = new Map<string, Path2D>();

function geometry(source: string): Path2D {
  const existing = paths.get(source);
  if (existing) return existing;
  const path = new Path2D(source);
  paths.set(source, path);
  return path;
}

export function Glyph(props: {
  paths: GlyphArtwork;
  size: number;
  tone?: Tone;
  color?: string;
  width?: number;
}) {
  const color = computed(() => props.color ?? token(ink[props.tone ?? "default"]));
  return <If when={typeof props.paths === "string"} else={
    <Canvas accessibilityElementsHidden style={{ width: props.size, height: props.size, flexShrink: 0, pointerEvents: "none" }}
      draw={(ctx, size) => {
        const scale = Math.min(size.width, size.height) / 24;
        ctx.scale(scale, scale);
        ctx.strokeStyle = color();
        ctx.lineWidth = props.width ?? 2;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        if (typeof props.paths !== "string") {
          for (const path of props.paths) ctx.stroke(geometry(path));
        }
      }} />
  }>
    <Image accessibilityElementsHidden src={iconSource(props.paths as LibraryIconName, props.width)}
      style={{ width: props.size, height: props.size, flexShrink: 0, objectFit: "contain", tintColor: color(), pointerEvents: "none" }} />
  </If>;
}
