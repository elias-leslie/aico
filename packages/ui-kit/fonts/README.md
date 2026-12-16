# Vendored fonts

Latin-subset `woff2` for the Lantern aesthetic. The four Lantern families are
SIL Open Font License 1.1; FreeMono is GPL-3+ with the font exception (embedding
in pages and apps is permitted). Redistribution in this form is permitted.

| File | Family / weight | Source |
|------|-----------------|--------|
| `Fraunces-Variable.woff2`, `Fraunces-Variable-Italic.woff2` | Fraunces, variable `wght 100–900` (display) | github.com/undercasetype/Fraunces — via `@fontsource-variable/fraunces` (latin) |
| `Pretendard-Regular.woff2`, `Pretendard-SemiBold.woff2` | Pretendard 400 / 600 (UI), Latin + symbols subset | github.com/orioncactus/pretendard — `pretendard` npm, subset with `pyftsubset --unicodes=U+0020-007E,U+00A0-024F,U+02B0-036F,U+1E00-1EFF,U+2000-20CF,U+2100-22FF,U+2300-23FF,U+25A0-27BF,U+FB00-FB06 --layout-features=kern,liga,clig,calt,ccmp,tnum,lnum,pnum,case,frac,subs,sups,zero --flavor=woff2 --name-IDs='*' --glyph-names --symbol-cmap --legacy-cmap --notdef-glyph --notdef-outline` |
| `Iosevka-400.woff2` | Iosevka 400 (mono), Latin + box-drawing/braille/symbols subset | github.com/be5invis/Iosevka — via `@fontsource/iosevka`, subset with `pyftsubset --unicodes=U+0020-007E,U+00A0-024F,U+02B0-036F,U+1E00-1EFF,U+2000-20CF,U+2100-22FF,U+2300-23FF,U+2500-27BF,U+2800-28FF,U+E0A0-E0D4,U+FB00-FB06 --layout-features=kern,liga,clig,calt,ccmp,tnum,lnum,pnum,case,frac,subs,sups,zero --flavor=woff2 --name-IDs='*' --glyph-names --symbol-cmap --legacy-cmap --notdef-glyph --notdef-outline` |
| `JetBrainsMono-Regular.woff2`, `JetBrainsMono-Bold.woff2` | JetBrains Mono 400 / 700 (web terminal), full glyph set | github.com/JetBrains/JetBrainsMono release v2.304, `fonts/webfonts/` |
| `FreeMono-Symbols.woff2` | FreeMono Symbols 400: 28 agent-TUI symbols the monos lack (⎿ ✻ ✢ ✳ ✽ ⏺ ⧉ …), fixed 600/1000 advance | GNU FreeFont `FreeMono.ttf` (Debian `fonts-freefont-ttf`), `pyftsubset --unicodes=<fonts.css unicode-range> --flavor=woff2 --no-hinting --layout-features=''` |

These were copied out of the npm packages (which are not kept as deps — only the
woff2 we use are vendored). To refresh: re-install the packages, copy the
matching `latin` woff2 from `node_modules/.../files/`, then uninstall again.
