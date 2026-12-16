# UX Visual Inventory — MewPocket (mew-pocket.de5.net)

SPA: all page paths serve `public/index.html`; `public/app.js` + `public/styles.css`.
Backend: hub Express (server.js) behind edge worker (`workers/mew-pocket-edge`).

## Pages / routes
| # | Route | How reached | States |
|---|-------|-------------|--------|
| 1 | `/` home (upload) | direct | empty; file chosen; uploading (progress); uploaded result (links); error (bad size/type) |
| 2 | `/faq.php` | nav/footer | content |
| 3 | `/tools.php` | nav/footer | content |
| 4 | `/legal.php` | footer | content |
| 5 | `/contact.php` | footer | content + contact form (validation, submit) |
| 6 | `/credits.php` | footer | content |
| 7 | `/nofun.php` | direct | content |
| 8 | `/litterbox.php` | direct | temp-upload mode? |
| 9 | `/user/` auth | nav "sign in" | login form, register form, validation errors |
| 10 | `/user/dashboard` | signed-in nav | requires account (test user) |
| 11 | `/a/<short>` album | from result/share | populated; missing id |
| 12 | `/files/:name`, `/i/:name` | result links | file view/download |
| 13 | `/ops` | direct | status console |
| 14 | `/admin` | direct | requires admin (NOT audited — no test admin; coverage gap) |

## Component groups
upload dropzone + progress; result link block (copy buttons); nav/header; footer;
auth forms; album grid; file viewer; ops dashboard cards; toasts/notices.

## Design system
Single stylesheet `public/styles.css` (tokens at top, to verify); fonts in
`public/assets/fonts`; illustrations in `public/assets/*.svg`, `catbox-qts`, `waifu`.
No component library; no enforcement script found.

## Performance notes to check
sw.js service worker, vendor dir, font loading, edge cache headers, image sizes.
