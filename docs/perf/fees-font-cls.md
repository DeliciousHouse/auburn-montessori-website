# How to measure the Fees & Hours font-swap shift

The badges and buttons share a wrapping row on desktop. Below 1024 px, stacking them gives each control its own line before the web font arrives, so the row cannot gain a line when the badge text changes width. The trade-off is a taller controls area at rest on narrow screens.

## Reproduce the comparison

1. In separate checkouts, build baseline `a1918d89f3f26f5deddcc091f0567f6816e8dcd6` and the PR branch with `npm ci` and `npm run build`. The candidate page source measured below is from `c4955ca8bf86abc50b4208495e7ff29a990f51f2`; this report and its runner do not change that source.
2. From the PR checkout, run the [font-shift probe](../../scripts/perf/fees-font-cls.mjs). If Puppeteer cannot locate its installed browser, set `CHROME_PATH` to an installed Chrome executable.

   ```bash
   node scripts/perf/fees-font-cls.mjs /path/to/baseline/dist dist > fees-font-cls.ndjson
   ```

3. Check for a zero exit and 60 sample lines after the settings line. Each sample includes the layout-shift entries, the computed CLS, and the controls row and following grid's geometry before and after Inter loads. If a navigation returns 404, pass the two **built `dist` directories**, not the checkout roots.

## What the probe measures

This compares two local production builds on loopback using headless Chrome, an 844 px viewport height, device scale factor 1, a new page with the HTTP cache disabled for each load, and no input. It alternates baseline and candidate for five loads per side at each width. It blocks third-party requests and resources other than the same-origin document, styles, scripts and fonts. It holds font requests through the first contentful paint and an additional 550 ms, checks that Inter loads, then captures shifts after a 150 ms observation period. CLS is the largest session-window sum (less than 1 s between shifts and less than 5 s total), excluding shifts associated with recent input.

This isolates font loading; it is not network throttling, a Lighthouse result, or a field CLS guarantee.

## Recorded comparison

Windows, Chrome `159.0.8154.110`, Node `26.13.1`. Values below are the five samples in run order, rounded to six decimals. The middle value of the sorted samples is the median; the samples also show the full range.

| Width | Baseline CLS | Candidate CLS | Following grid's movement at font swap (baseline → candidate) |
| ---: | --- | --- | ---: |
| 412 px | 0.127454 × 5 | 0 × 5 | +48 → 0 px |
| 640 px | 0.000729 × 5 | 0 × 5 | 0 → 0 px |
| 768 px | 0.392346 × 5 | 0.000311 × 5 | +48 → 0 px |
| 900 px | 0.016837, 0.016855, 0.016837, 0.016837, 0.016837 | 0.006392 × 5 | 0 → 0 px |
| 1024 px | 0.013716, 0.012506, 0.013716, 0.013716, 0.013716 | 0.013716 × 5 | 0 → 0 px |
| 1280 px | 0.002499 × 5 | 0.002499, 0.002499, 0.002499, 0.002499, 0.004322 | 0 → 0 px |

The 48 px jump was reproduced at 412 and 768 px on the baseline and not on the candidate. At 1024 px both sides had the same median page CLS, with no movement of the following grid on either side. At 1280 px the medians also matched, with one higher candidate sample. The original one-shot probe at commit `142742f7b84c67a70084a76cbed44aaed4c1bac2` returned `0.013777796126089956` at 1024 px (exit 1 against the original PR description's `0.006` claim). That claim is withdrawn, not used as a product or CI threshold. The historical `0.397` at 768 px is also withdrawn; the baseline in the table is a new build measurement, not a reproduction of that historical run.
