# Auburn Montessori School (Static Website)

Static marketing + parent information site for Auburn Montessori School - The Children's House.

- Static build (Astro + Tailwind), no login or database; optional chat service
- Mobile-first responsive, accessible, fast
- Content is kept in editable JSON files under `src/data/`

## Design system

Colors, typography, spacing, buttons, cards, and layout are defined as design tokens and components. See **[docs/design-system.md](docs/design-system.md)** for the full reference. A page-by-page summary of the design refresh is in **[docs/design-refresh-summary.md](docs/design-refresh-summary.md)**.

## Environment variable (required for production)

The canonical site/domain is configured via:

- `SITE_URL` (example: `https://auburnmontessori.org`)

This is wired into `astro.config.mjs` so canonical URLs and the sitemap are correct at build time.

## Local development (Node)

```bash
npm install
npm run dev
```

Dev server runs on `http://localhost:4321` by default.

For performance checks, see the [mobile Lighthouse workflow](docs/perf/lighthouse-baseline.md) and the [Fees & Hours font-shift comparison](docs/perf/fees-font-cls.md).

Before committing, run `npm run build` to confirm the site builds. For type checking, install `@astrojs/check` and `typescript` and run `npm run check`.

To test sitemap/canonical behavior locally:

```bash
SITE_URL=https://auburnmontessori.org npm run build
```

## Docker (production container)

The production image is built in CI and published to GitHub Container Registry (GHCR). To run it locally (e.g. after logging in to GHCR if the package is private):

```bash
docker compose up -d
```

The production service requires the runtime contact file and the external `docker-stack` network described below; the reverse proxy provides access to the service.

## Docker (local dev)

```bash
docker compose --profile dev up website-dev
```

Open `http://localhost:4321`.

## Deployment

Deploys run on push to `main`: the self-hosted GitHub Actions runner builds and pushes the GHCR image, then runs `docker compose pull && docker compose up -d` from its checkout on the VPS. No local Docker build is required.

### Inquiry contact runtime file

Before deploying, provision `/var/lib/auburn-montessori-website/contact/inquiry-contact.json` on the VPS, outside the checkout and build context. Compose binds **only that file** read-only to `/usr/share/nginx/html/inquiry-contact.json`; it fails rather than creating a missing host path. The file must be readable by nginx in the container and contain a JSON object with string keys `email` and `phone`. The email must be a plain address (no display name or mailto parameters); `phone` is a North American E.164 number (`+1` followed by ten digits). Use the approved values on the host only. They are public to visitors at `/inquiry-contact.json`, but must not be committed, added to the image, or included in test evidence.

The page fetches this same-origin file without caching. If it is missing, invalid, or unreachable, inquiry links and tour submission stay disabled; the separately labelled official school contact still works. After replacing the file by rename, recreate the container so the file bind sees the new inode; verify the links with an authorized browser without sending a message or submitting the tour form.

For local development, use only the reserved synthetic fixture:

```bash
cp tests/fixtures/inquiry-contact.json public/inquiry-contact.json
npm run dev
```

Remove `public/inquiry-contact.json` when finished and before a local build: Astro copies public files into its output. This local path is ignored by Git and excluded from Docker's build context; never put actual contact details there. To test the unavailable state, remove or temporarily rename the synthetic file. The production Compose bind is not needed for the normal Node dev server. `npm run verify` builds the site and runs the synthetic browser tests; Chrome is required.

To roll back, revert the site commit on `main` through the normal review/deploy process. After the reverted image and Compose configuration are running, verify that the previous tour and general-inquiry routing is restored without sending email or submitting a tour. The runtime file can remain outside the checkout; the reverted configuration no longer mounts it.

### School chat

`chat/` is a small service that answers visitors' questions through a Hermes agent on the same server. Its school reference material comes from the public files in `src/data/` and `chat/calendar.md`. nginx passes `/api/chat` and `/api/tour` to it. The website runs without the chat service.

Use the dedicated Hermes profile `school-chat` with no tools, plugins or memory, reachable only from the Docker network. These are requirements for the VPS setup, not guarantees enforced by the website.

The service reads `/var/lib/auburn-montessori-website/chat/config.json` (owner uid 1000, mode 400). After changing it, run `docker compose restart chat`:

```json
{ "hermesUrl": "http://<docker gateway>:<port>", "hermesKey": "...", "langfuse": { "baseUrl": "https://...", "publicKey": "...", "secretKey": "..." }, "tour": { "resendKey": "...", "from": "Auburn Montessori website <...>" } }
```

The page shows "Ask a question" if `GET /api/chat` reports `ready: true` on page load. Readiness requires both a non-blank `hermesKey` and an absolute HTTP(S) `hermesUrl` without credentials, a query or a fragment, as well as remaining daily capacity. A failed model request hides the button on new page loads for one minute, or until a model request succeeds. The check does not contact the model or verify the key, so it cannot detect an outage before a request fails or confirm recovery when the minute expires. The same answer has `tour` (the tour form can send email) and `limit` (not ready only because today's questions are used up).

`POST /api/chat` answers with one JSON object or, with `"stream": true`, with one JSON object per line: `{"text"}` pieces, then a last `{"done", "answer", "links"}` or `{"error"}` that replaces them. Pieces are sent only once the agent's LINKS line has arrived, and only up to the first word that must not be shown, so a reply that is not marked as an answer is never shown, not even in part. No proxy in front may buffer this response; the service sends `X-Accel-Buffering: no`.

`POST /api/tour` emails a tour request from the chat window through Resend to the `email` in the inquiry contact file (mounted at `/run/contact/inquiry-contact.json`). It needs `tour` in `config.json`, with a sender on a domain verified in Resend. Without that or a valid contact file the form stays off. The parent gets no confirmation email. What a parent enters is not sent to the AI or written to a log. After replacing the contact file by rename, recreate the chat container too.

With `langfuse` set, each question is logged with the emails and phone numbers it recognizes removed, plus `stop_reason` (`answered`, `blocked` or `failed`), `links`, and `gap`: `true` when the school information did not have the answer. A tour request is logged only as `tour-request` with `result` `sent` or `failed`. Health checks use a session id starting with `healthcheck-`.

Limits: 500 characters per question, 20 questions per hour per visitor address, and 200 model requests per UTC day across all visitors. Tour requests: 3 per hour per visitor address and 30 per UTC day. The counters are in memory and reset when the chat service restarts. To turn the chat off, remove the file and restart the service. When `public/documents/calendar.pdf` changes, update `chat/calendar.md` too; a test checks this.

### One-time VPS setup

1. **Install Docker and the Compose plugin** (e.g. Docker Engine + `docker compose` v2).

2. **Create the app directory:**
   ```bash
   sudo mkdir -p /opt/moms-website
   sudo chown "$USER:$USER" /opt/moms-website
   cd /opt/moms-website
   ```

3. **Place the Compose file** (clone the repo or copy `docker-compose.yml` from this repo into `/opt/moms-website`).

4. **Create `.env`** in `/opt/moms-website` (do not commit this file):
   ```bash
   APP_PORT=8080
   SITE_URL=https://auburnmontessori.org
   ```
   `SITE_URL` is also set at build time via GitHub Secrets; the value here is for any runtime use.  
   If the GHCR package is **private**, add so the VPS can pull images:
   ```bash
   GHCR_USERNAME=your-github-username
   GHCR_PAT=your-personal-access-token-with-read-packages
   ```
   The deploy script will run `docker login ghcr.io` using these when present.

5. **Start the stack once (optional; CI will do this on first deploy):**
   ```bash
   docker compose up -d
   ```

6. **Connect your reverse proxy** to the external `docker-stack` network and route traffic to the website service on port 80. This Compose file does not publish a host port.

### GitHub Secrets

In the repo: **Settings → Secrets and variables → Actions**, add:

| Secret | Required | Description |
|--------|----------|-------------|
| `VPS_HOST` | Yes | VPS hostname or IP |
| `VPS_USER` | Yes | SSH user for deploy |
| `MOMS_WEBSITE` | Yes | SSH private key for deploy (full key, including `-----BEGIN ... -----`) |
| `VPS_PORT` | No | SSH port (default `22`) |
| `SITE_URL` | No | Canonical site URL for build (sitemap/canonicals); defaults to `https://auburnmontessori.org` in the workflow |

**Note:** If the GHCR package is private, the VPS must be able to pull from `ghcr.io`. Set `GHCR_USERNAME` and `GHCR_PAT` in `/opt/moms-website/.env`; the deploy workflow will run `docker login ghcr.io` using that PAT (needs `read:packages`).

## Where to update content

Most content is in `src/data/`:

- `src/data/site.json` (address/phone/email/site metadata)
- `src/data/home.json` (home page hero + philosophy/mission/vision)
- `src/data/about.json` (purpose/objectives + Montessori approach bullets)
- `src/data/educators.json` (educator/staff bios)
- `src/data/fees-hours.json` (fees, hours, payment policies for the current school year)
- `src/data/fees-hours-2027-2028.json` (next school year's fees; the handbook page quotes these)
- `src/data/resources.json` (parent resources link groups)
- `src/data/calendar.json` (calendar links, optional calendar PDF)
- `src/data/programs.json` (Preschool + Elementary program content and images)
- `src/data/hero-slides.ts` (homepage slideshow images + alt text)

Blog posts are Markdown files in `src/content/blog/`, one per post. The file name becomes the address (`/blog/file-name`). Copy an existing post for the fields at the top; `image` is optional and needs `imageAlt`. A generated picture must never show people or the school. State only what the school has published, and use a photo of children only when their family signed the photo release.

Brightwheel links and photo source options are centralized in:

- `src/config/siteConfig.ts`

## PDFs (public/static assets)

PDFs live in `public/documents/` and are linked consistently throughout the site:

- `public/documents/calendar.pdf` — original downloadable calendar. Keep `calendar-preview.svg` in sync when replacing it; the preview contains all five pages, not a rewritten calendar.
- `public/documents/parent-handbook.pdf` (2027-2028; its text is also in `src/data/parent-handbook.md`)
- `public/documents/parent-handbook-2026-2027.pdf`
- `public/documents/fees-hours-2026-2027.pdf` (embedded + downloadable)
- `public/documents/fees-hours-2027-2028.pdf`
- `public/documents/school-readiness-guidelines.pdf`

Replace these files with the current-year versions as needed (keep filenames the same to avoid changing links).

To regenerate the calendar preview from the original PDF (one-time asset tooling, not a site dependency), run this Python with PyMuPDF:

```python
from pathlib import Path
from hashlib import sha256
import re
import pymupdf

pdf = Path('public/documents/calendar.pdf')
doc = pymupdf.open(pdf)
height = sum(p.rect.height for p in doc) + 24 * (len(doc) - 1)
svg = [f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="612" height="{height:g}" viewBox="0 0 612 {height:g}">',
       f'<!-- Source: calendar.pdf SHA-256 {sha256(pdf.read_bytes()).hexdigest()} -->',
       f'<rect width="612" height="{height:g}" fill="white"/>']
y = 0
for i, page in enumerate(doc):
    content = page.get_svg_image()
    content = re.sub(r'id="([^"]+)"', rf'id="p{i}-\1"', content)
    content = re.sub(r'(?:xlink:)?href="#([^"]+)"', rf'xlink:href="#p{i}-\1"', content)
    content = re.sub(r'url\(#([^)]+)\)', rf'url(#p{i}-\1)', content)
    svg.append(f'<g transform="translate(0 {y:g})">{content}</g>')
    y += page.rect.height + 24
Path('public/documents/calendar-preview.svg').write_text('\n'.join(svg + ['</svg>']), encoding='utf-8')
```

If the page count or dimensions change, update the preview's `width`/`height`, page-count copy, and `tests/calendar.test.mjs`. Review every page at desktop and mobile sizes before publishing.

## Images

- **Logo:** `public/images/brand/logo.webp`
- **Welcome hero slideshow:** `public/images/hero/` (with README and placeholders)
- **Programs galleries:** `public/images/programs/preschool/` and `public/images/programs/elementary/`

Use local school-approved photography by default. If a public Brightwheel embed URL is available later, configure `photos.source` and `photos.brightwheelEmbedUrl` in `src/config/siteConfig.ts`.

## Brightwheel links (required)

Parent sign-in URL:

`https://schools.mybrightwheel.com/sign-in?redirect`

Other Brightwheel links (student registration and documents) are configured in `src/config/siteConfig.ts` and intentionally default to empty placeholders until published.
