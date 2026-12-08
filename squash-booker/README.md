# UVic Squash Quick Book

A Safari userscript that turns UVic's CARSA squash booking page into one
grid (courts across, times down) where booking is **tap a cell → Confirm**.

It runs inside your own Safari tab on `activeliving.uvic.ca`. It never sees
your password, never touches the login or Duo pages, and has no server.

## Why a userscript and not a server-hosted PWA

The original plan was a PWA plus a Playwright server. Research showed three blockers:

| Question | Finding |
| --- | --- |
| Can the app embed UVic's login in an iframe? | No. Duo's Universal Prompt refuses to load in iframes ([Duo help](https://help.duo.com/s/article/8864)). |
| Can a server reuse the login I do on my phone? | No. UVic's session cookies live in your phone's browser and are `HttpOnly`, so no other site or server can read them. A server would need its own login, typed into a streamed remote browser, which breaks Face ID autofill and sends your password through the server. |
| Can availability be scraped without signing in? | No. `/booking/<squash-id>` redirects to `/Account/SignIn`. |

A userscript runs on UVic's own page, so it uses the session you already have.

## Install on iPhone (5 minutes, free)

1. Install **Userscripts** from the App Store (free, open source).
2. Settings → Apps → Safari → Extensions → Userscripts → turn on, and allow it on `activeliving.uvic.ca`.
3. In Safari, open the raw URL of `uvic-squash.user.js` from this repo and tap the Userscripts
   button in the address bar → **Install**. (Or copy the file into the Userscripts folder in Files.)
4. Make a home-screen icon with the Shortcuts app:
   1. Shortcuts → **+** → Add Action → **Open URLs**.
   2. URL: `https://activeliving.uvic.ca/booking/de70c833-75e0-4986-9441-135cba7d14f5`
   3. Name it "Squash", tap the share icon → **Add to Home Screen**, pick an icon.

   Tapping it opens the page in Safari, where the userscript runs.

> Don't use Safari's own "Add to Home Screen" on the page: that opens it as a standalone web app,
> and iOS doesn't run Safari extensions there, so the grid wouldn't appear.

## How booking works

**Session still valid:** open the favorite → grid loads → tap a cell → Confirm → "Booked" message.

**Session expired:** opening the favorite lands on UVic's sign-in page. Tap NetLink ID, let Face ID
fill the password, tap Login, approve Duo. UVic returns you to the grid.
If the session expires *between* tapping Confirm and the booking, the script saves your pick,
sends you to UVic's login, and finishes that booking when you come back (within 10 minutes).

**CAPTCHA:** if UVic asks for one, the script hides itself so you can solve it on UVic's page.
It never tries to solve CAPTCHAs.

## Grid colours

- Green **2** = empty court
- Yellow **1** = a partner already holds it
- Grey **0** = taken (not tappable)

The grid loads fresh every time you open it, and re-reads the courts every minute while it stays on screen.

## If the grid is empty

UVic uses Innosoft Fusion. The selectors in `SELECTORS` at the top of the script come from another
Fusion site and haven't been checked against UVic's signed-in page yet. To check them on a Mac:
open the squash page in Safari, Develop → Show Web Inspector, and look for the date buttons,
court tabs and slot rows. Update `SELECTORS` to match.

## Develop

```bash
npm test        # unit tests for the time/spot parsing and grid helpers (Node 18+)
```

Code layout (all in `uvic-squash.user.js`):
1. **Pure helpers**: parsing and grid building, unit-tested.
2. **Reading UVic's page**: clicks date/court tabs and reads slot rows.
3. **Booking**: clicks UVic's own Book button and reads the `/booking/reserve` answer.
4. **Pending booking**: localStorage handoff across the login redirect.
5. **UI**: the overlay grid, confirm bar and "My bookings" panel.

## Rules this respects

- Max 72 h ahead and 1 booking per day are enforced by UVic; the script just shows UVic's error.
- Cancel at least 2 h before or you get a no-show strike. Cancel on UVic's own page.
