# PR-Social-Auto starter

A small Node.js bridge to the PR.SOCIAL Worker API.

## Deploy on Render

- Create a Web Service from this GitHub repository.
- Build command: `npm install`
- Start command: `npm start`
- Set `PR_SOCIAL_API_TOKEN` and `ADMIN_SECRET` in Render Environment Variables.
- Do not commit real tokens or secrets.

## Routes

- `GET /health` — public health check.
- `GET /api/status` — requires `x-admin-secret`.
- `GET /api/services` — requires `x-admin-secret`.
- `GET /api/accounts` — requires `x-admin-secret`.
- `POST /api/accounts/add` — requires `x-admin-secret`.

## Important safety note

This starter only provides a basic API bridge. It does not fetch or execute social tasks,
and it does not report tasks as completed. Add an authorized execution adapter for each
supported platform and verify the real outcome before implementing task reporting.
Respect the account's approved limit of 1,000 tasks per day.
