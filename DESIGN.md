# OpenHex • spectator edition

For bot builders and spectators. A dark editorial sports page with a daylight board. One centred 1280px measure, 32px desktop gutters and 16px phone gutters. Preserve large-screen zoom. The game is the illustration.

## Tokens

- Newsreader 400 for display and titles. Hanken Grotesk 400/500/600 for everything else, with tabular figures. Scale in px — 12 label, 14 detail, 16 body, 20 lead, 40 section, 64 display. On small screens use 40 for display and 20 for compact titles. Display leading 1, text 1.5 and labels 1.25.
- Space in px — 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96. Hairlines 1px. Controls 44px. Radius 8px. One elevated shadow 0 8px 32px #0002 for floating previews only.
- Dark / light neutrals — canvas #141716 / #fafaf7, panel #1c201f / #ffffff, recess #101312 / #f1f3ef, raised #303634 / #e0e6e1, rule #393f3c / #cfd5d1, secondary #b3bdb7 / #505b55, ink #f5f5ed / #141716.
- Brand celadon #a6e3c4 / #176348 for actions, leaders and primary series. Accent apricot #ffbe85 / #91440e for the opposing series. Brand fills take canvas text. Retain game-specific terrain, colours, geometry and event timing as gameplay encodings.
- One 180ms ease-out transition for interface state. Anything pressable answers the pointer with a small move of 4px or less: arrows slide, rows gain a brand edge, the highlight glides. The only loop is the live dot. No decorative entrances. Motion is on by default; a device that asks for less gets a button to turn it off. Keyboard focus uses a 2px brand outline.
- Use native links, buttons, tables, disclosure and select in the static HTML client. Keep one filled action. Labels and numerals carry the meaning of colour.
- Code uses the system monospace font. The guide is one 232px contents column and one reading column, text at most 72 characters wide, code and tables at full width. Its text lives in `firebase/public/pages/`, one HTML file a page.
- The race answers who is winning: each point is a piece on the bot's track, as wide as it is worth, against the winning total. The timeline answers when: one bar beside the play controls, with a mark in the scorer's colour at each point.
