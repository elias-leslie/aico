# Client-ready invoices and time descriptions

The owner reviews work in Time. The client sees outcomes and charges. Only an explicit issue action freezes a new invoice.

1. **Review time.** Separate approved, draft and invoiced totals. Keep agent time optional and show the effect on allowance and overage before adding a draft. Review aliases without modifying the source identity, rate, entry ID or sync requirements. Start from the project's billing period.
2. **Describe work.** Keep private notes and local evidence outside client text. Batch suggestions from scoped evidence, protect manual edits and flag missing, stale or conflicting evidence. Exclude unrelated work. Describe necessary launch support in general terms. The owner resolves uncertain work before issue.
3. **Preview and print.** Lead with client, date, role, outcome and a few natural deliverables with hours. Retain exact charges, allowance, rollover and total. Default to one compact page with an optional sanitized appendix. Mark drafts clearly. Show incomplete sync internally during preview and enforce the full check at issue.
4. **Freeze and sync.** Preserve line IDs, invoice locks, original rates and rounding. Store the reviewed presentation with new snapshots. Support old snapshots without rewriting them. Keep private fields out of shared state.

Use synthetic records for domain, route, sync, desktop, phone and print checks. Verify the example of 9h 30m out of 24h with a $3,000 retainer and $400 in subscriptions. Check stale changes, partial evidence, privacy and two-hub behavior. Activation belongs to the coordinator.

## Owner billing

The first four phases landed locally and passed focused domain, server, UI and synthetic print checks. Monthly drafts show missing sync before period close. The owner confirms each description. Commit subjects supply scoped evidence for automatic time. Other entries need a manual outcome.

5. **Billing identity and records.** Keep the project's payee, optional business, contact, payment instructions, terms and display prefix independent of the login. Use the existing billing role. Freeze public fields only on new invoices. Keep canonical numbers and locks intact. Do not collect tax IDs or forms.
6. **Owner totals and export.** Record full payment status and date separately from frozen invoices. Separate services, subscriptions, reimbursements and discounts. Enter actual costs independently of charges. Show received amounts for the selected calendar year and a private reserve estimate, initially 30% of positive receipts less recorded costs. Export annual CSV for the CPA. Show missing records and avoid assumptions about deductibility. Restrict records and export to the owner.

Verify with synthetic invoices, existing and new snapshots, owner-hub sync, collaborator denial, date boundaries, charges versus costs, exact cents, CSV safety, and print isolation. Publish and activate nothing from this lane.

## Client setup and tax paperwork

The private billing checkpoint includes owner-calendar receipts, separate costs, frozen public profiles, annual figures and a CSV with canonical and visible invoice numbers. Automatic description attempts are keyed to evidence and the owner can retry them manually.

7. **Client setup.** Associate each billing project with a payer explicitly. Show the actual billing identity, role and rates, then share dated agreement, W-9 and payment-method steps across the linked projects. Support undo and private plain-text vault locators. Never store forms, tax IDs, credentials or arbitrary links. Viewing the [IRS W-9 page](https://www.irs.gov/forms-pubs/about-form-w-9) makes no changes.
8. **Owner Billing.** Give the owner one overview of receipts, actual costs and reserve by calendar year, with payer breakdowns, estimated payments recorded against their tax year, and the remaining target. Reuse project payment and cost controls. Show unlinked projects and missing records explicitly.
9. **Tax review.** Track reconciliation, expense review, payer 1099 comparisons and filing. Give the owner annual figures to take to the CPA. Keep private records off invoices, shared state, model evidence and notifications. Send a generic reminder through the existing Android path to review whether a payment is needed. Use the [IRS calendar](https://www.irs.gov/faqs/estimated-tax/individuals/individuals-2), holiday adjustments and configurable exceptions. Link to [IRS Direct Pay](https://www.irs.gov/payments/direct-pay-with-bank-account). No filing or payment automation.

Use owner-local dates throughout. Test January payments for the prior tax year, holidays, deduplication with no backfill, same-name payers, collaborator denial, private references, arithmetic and rendered views on both screen sizes.

## Local verification

- **Time and invoices.** Preview can show approved work while peers are behind. Issue still checks the selected work, locks and watermarks. An owner opening Time requests one local batch of up to 24 eligible entries for the saved period. A recorded attempt prevents repeated calls on unchanged evidence, including failed and uncertain results. The owner can retry or edit. Private owner notes on a contributor’s work are stored separately from that person’s edits.
- **Billing records.** Synthetic checks covered the owner-local year boundary, full payments, unknown legacy status, recorded costs, exact cents, display numbers and canonical IDs. A paid subscription charge does not create a cost. The reserve uses recorded receipts less recorded costs and is only a planning estimate.
- **Setup and tax review.** Billing is available from Projects, the sidebar and search for owners with billing enabled. The payer filter stays in the page and narrows only payer and project lists. Totals, tax review and CPA export cover all billing projects. The January reminder opens `/billing`. On the adjusted review day the owner can switch to the prior tax year in one tap. Changes for relief belong in `packages/web-server/data/tax-calendar.json`, keyed by tax year and installment. The calendar follows [IRS holiday guidance](https://www.irs.gov/publications/p509) and the [federal holiday calendar](https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/).

The final managed run passed 297 focused tests, including owner-hub sync, collaborator denial and a stubbed notification queue. Source UI checks and 22 desktop and phone captures passed. The synthetic draft, dialog print and issued invoice each fit one page. Enabling the appendix added a second page. Larger invoices may need more pages. The captures use rendered application components with synthetic data. These checks did not activate a build, send a phone alert, touch live billing or publish anything.
