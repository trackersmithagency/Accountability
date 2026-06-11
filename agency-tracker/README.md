# Agency Activity Tracker

Multi-user activity tracker for your agency: daily production & recruiting logging, weekly goals with on/off-track pacing, Symmetry-style contract promotions (Pro Track + Slingshot), badges, personal records, WhatsApp celebration sharing, and a team leaderboard.

## Quick Start

Requires [Node.js](https://nodejs.org) 22.5 or newer (the database is built into Node — nothing to compile).

```bash
npm install
npm start
```

Open http://localhost:3000

**First run:** the server creates your admin account and prints a temporary password to the terminal. Log in (email: `brad@smithagency.us` by default) and change it under Account. You can override with env vars: `ADMIN_EMAIL=you@x.com ADMIN_PASSWORD=secret npm start`.

## Hosting (so agents can log in from anywhere)

Any small Node host works — Render, Railway, Fly.io, DigitalOcean ($5–10/mo), or an always-on office computer with a port forwarded. The database is a single file (`tracker.db`) next to `server.js` — **back it up regularly** (copy the file). Set the `PORT` env var if the host requires it. Use a host that gives you HTTPS (Render/Railway do this automatically).

## How to Use

**Admin (you):**
1. **Agents tab** — add each agent with their email, a temp password, and their **current commission level** (80–130) plus the date that level took effect. Promotion tracking counts placed premium from that date forward.
2. **Placed Business tab** — each month, upload your placed/issued report (CSV: `Agent Email, Month, Net Placed Premium, Placed Apps`, template provided). This drives placement rates and promotion qualification.
3. **Promotions tab** — agents who hit their volume for the required consecutive months (or a Slingshot month) are flagged. Verify the guardrail checklist ($150+ PPL, 60% placement avg, etc.) and click Approve.
4. **Settings tab** — edit lead types, social platforms, promotion requirements, point weights, and the guardrail checklist.

**Agents:**
- Log activity daily (production, leads by type, social posts by platform, recruiting).
- See their dashboard: weekly goal pacing, current level, and exactly what they need for the next level (standard vs. Slingshot).
- Earn badges (dial milestones 100/250/500/750/1000, streaks, 10K weeks…) and set personal records — each pops a celebration with a one-tap **Share to WhatsApp** button to drop in your group chat.

## Promotion Rules (as configured)

- Levels 80 → 130, five points at a time, no skipping.
- Pro Track (personal Net Placed Premium): $2,500/$5,000/$10,000/$15,000/$20,000/$25,000/$30,000/$35,000/$45,000 for 85→125.
- 2 consecutive qualifying months for 85–120; 3 for 125–130.
- **Slingshot:** 85/90/95 in a single month at $5,000/$7,500/$12,500.
- 130 (Owner Track: $225k agency volume + 45 writers) is handled manually — set the level on the Agents tab.
- All requirements are editable in Settings.

## Backup

Copy `tracker.db` somewhere safe on a schedule (it's the entire database).
