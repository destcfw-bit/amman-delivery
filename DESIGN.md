# AMMAN DELIVERY — NOIR design system

Black canvas, red light, white hierarchy. Green is reserved for money owed **to** a captain, red for debts, amber for floor fees.

## Files
| File | Role |
|---|---|
| `public/assets/ui/amman-ui.css` | The only stylesheet. Tokens, components, shells for all four pages, responsive rules, reduced-motion and print. |
| `public/assets/ui/amman-fx.js` | Cinematic layer, presentation only: once-per-session intro curtain, ambient ember canvas, button ripple, panel spotlight, number count-up, and a loading bar for slow `/api/` calls. |
| `public/assets/ui/captain-shell.js` | Captain navigation (side links + floating bottom tabs), movement timeline, password toggle, login polish (Arabic digits, remember phone, Caps Lock, wait overlay). |
| `public/assets/fonts/` | Self-hosted Cairo (Arabic + Latin). No external font requests. |

## Pages
- `admin.html`: grouped sidebar (العمل اليومي / الكباتن / الإعدادات), a drawer on mobile, live system pulse in the top bar.
- `captain.html`: balance hero card, week card, metrics, timeline of movements, floating tab bar on mobile.
- `index.html`: live operations monitor. The status badges come from `/api/admin/runtime-status`, never hard-coded.
- `register.html`: 4-step application card.

## Rules
- No `<style>` blocks or extra stylesheets in pages (enforced by `test/identity.test.js`).
- Motion never changes data. Everything respects `prefers-reduced-motion`.
- To add an intro to a page, add `data-intro="name"` on `<body>`. It plays once per browser session.
- Number count-up: `AmmanFX.count('#id1,#id2')`.
