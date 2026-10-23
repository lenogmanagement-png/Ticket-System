import { readFileSync } from 'node:fs';
import fontkit from '@pdf-lib/fontkit';

// Keep original Microsoft distribution packages and notices beside their
// unmodified installed files. Never use a platform font or a visual substitute.
const specifications = {
  body: ['times32/Times.TTF', 'TimesNewRomanPSMT'],
  bold: ['times32/Timesbd.TTF', 'TimesNewRomanPS-BoldMT'],
  control: ['arial32/Arial.TTF', 'ArialMT'],
};
export const officialPdfFonts = Object.fromEntries(Object.entries(specifications).map(([role, [file, name]]) => {
  const bytes = readFileSync(new URL(`./fonts/microsoft-core/${file}`, import.meta.url));
  const face = fontkit.create(bytes), rights = face['OS/2'].fsType;
  if (face.postscriptName !== name || rights.noEmbedding || rights.bitmapOnly || rights.noSubsetting) {
    throw new Error(`Official CAPA font ${name} is unavailable or does not permit PDF subset embedding.`);
  }
  return [role, { bytes, face }];
}));

export function requireFontCharacters(text, role = 'body') {
  const face = officialPdfFonts[role].face;
  const missing = [...new Set([...text].filter(char => !/\s/u.test(char) && !face.hasGlyphForCodePoint(char.codePointAt(0))))];
  if (missing.length) throw new Error(`Official CAPA font ${face.postscriptName} cannot render ${missing.map(char => `U+${char.codePointAt(0).toString(16).toUpperCase()}`).join(', ')}. Supply a licensed Times New Roman font with the required glyphs; font substitution is disabled.`);
}
