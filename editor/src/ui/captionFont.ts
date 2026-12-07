// Montserrat ExtraBold (OFL, bundled): the caption font. The page and the media worker both load it
// with FontFace, so the preview and the exported frames are drawn with the same glyphs.
import latinExtUrl from "./fonts/montserrat-latin-ext-800-normal.woff2?url";
import latinUrl from "./fonts/montserrat-latin-800-normal.woff2?url";

export const CAPTION_FAMILY = "Montserrat";

const FACES = [
  {
    url: latinUrl,
    unicodeRange:
      "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
  },
  {
    url: latinExtUrl,
    unicodeRange:
      "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF",
  },
];

let loading: Promise<void> | null = null;

/** The FontFaceSet of this context: document.fonts on the page, self.fonts in a worker. */
function fontSet(): FontFaceSet {
  const g = globalThis as unknown as { document?: Document; fonts?: FontFaceSet };
  const set = g.document?.fonts ?? g.fonts;
  if (!set) throw new Error("This browser can't load fonts here, so captions can't be drawn.");
  return set;
}

/**
 * Loads both subsets once per context and checks they are usable. Rejects (rather than falling back
 * to another font) so an export never silently differs from the preview.
 */
export function loadCaptionFont(): Promise<void> {
  loading ??= (async () => {
    const set = fontSet();
    const faces = FACES.map(
      (f) => new FontFace(CAPTION_FAMILY, `url(${JSON.stringify(new URL(f.url, import.meta.url).href)}) format("woff2")`, { weight: "800", unicodeRange: f.unicodeRange }),
    );
    for (const face of faces) set.add(face);
    try {
      await Promise.all(faces.map((face) => face.load()));
      if (!set.check(`800 20px ${CAPTION_FAMILY}`, "Ag")) throw new Error("it isn't usable after loading");
    } catch (err) {
      for (const face of faces) set.delete(face);
      throw err;
    }
  })().catch((err: unknown) => {
    loading = null;
    throw new Error(`Couldn't load the caption font: ${err instanceof Error ? err.message : String(err)}`);
  });
  return loading;
}
