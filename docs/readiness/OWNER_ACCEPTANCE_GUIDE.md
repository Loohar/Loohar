# Owner acceptance guide: production release f34e71f

Do these yourself on production. They create real records in your own restaurant; use a restaurant you own and only cash, with small amounts you will reconcile. Do not process cards. Stop and tell Loohar engineering at the first unexpected result; do not retry a payment that looks wrong.

Before you start: web https://loohar.com/version.json and API https://loohar-api.onrender.com/version both show commitSha f34e71fbe8b128b693eecd525bdf5c1141b112de.

1. Sign in with your owner account at https://loohar.com/login. Expect the two-step code prompt. Result: signed in, or what error.
2. Open Settings > Security & Audit Logs. Confirm your restaurant name is yours and no other restaurant's data is shown.
3. Open the register on a handheld or browser (POS), unlock with your PIN, open a shift with a counted starting cash amount.
4. Ring one cash order (one menu item). Take cash, check the change shown, finish. Check the receipt text and that the kitchen screen showed the ticket.
5. Try to pay the same order again (use back or reload). Expect a refusal, not a second payment.
6. Refund part of that cash sale from the register. Expect the drawer total to drop by that amount.
7. Close the shift with the real counted cash. Expect expected cash = start + sale - refund, and a variance of zero if you counted right.
8. Open Reports > daily. Expect one sale, one refund, totals matching steps 4 to 7.
9. Open the public site of your restaurant and a search for "loohar" restaurants: sample and test restaurants must not appear in https://loohar.com/sitemap.xml (currently two URLs).
10. Menu images and logo: open your public menu page and POS menu; confirm images display. Report any missing image with its URL.
11. Register a new restaurant at https://loohar.com/signup using a throwaway email you control, then tell us so the account can be removed by an approved procedure (do not delete it yourself).
Report to: contact@loohar.com or this session. Include time, the step number and a screenshot. Do not paste passwords, codes or tokens.
Engineering follow-up after your report: check logs for the window, compare database rows, record the outcome in the release register.
