# PaperTrade ProofRun Suite

ProofRun is the production end-to-end QA standard for PaperTrade's commercial
readiness flows. Reusable flow definitions live in `docs/proofrun/flows/`.
Executed run records should be saved in `docs/proofrun/runs/`, with private raw
evidence stored in `network-ops/artifacts/proofrun/p2ppsr/PaperTrade/`.

## Initial Flow Order

Run these first because they build confidence from the public reader funnel into
wallet conversion, recovery, creator supply, and settlement.

1. `papertrade-reader-free-first-page.proofrun.yaml`
2. `papertrade-reader-paid-page-purchase.proofrun.yaml`
3. `papertrade-reader-paid-page-reread-no-second-charge.proofrun.yaml`
4. `papertrade-wallet-failure-recovery.proofrun.yaml`
5. `papertrade-feedback-usercom-signals.proofrun.yaml`
6. `papertrade-author-submission-preview.proofrun.yaml`
7. `papertrade-admin-review-ledger-payout.proofrun.yaml`

Each flow defines its own production preflight, wallet/device matrix, safety
limits, user steps, acceptance criteria, telemetry expectations, performance
thresholds, and evidence requirements.

## Interrupted paid reading on Terra

Run the following addition to the paid-page and reread journeys on the guarded
PDF fixture with an isolated, funded Terra wallet. Pin the fixture image and
wallet artifact. Use two fresh locked pages and independently read the wallet
balance, merchant payment and entitlement records for each case.

1. Cancel the wallet review before signing. Check access again and verify
   zero debits, payments and entitlements.
2. On a fresh page, approve once and interrupt after the wallet returns the
   signed payment and before it reaches the merchant. Quit and reopen the
   same reader. **Check access** must make no payment request. Choose **Retry
   original delivery** once. Require the original payment and entitlement,
   one total debit that matches the quoted total, and no additional approval
   to spend.
3. On the other fresh page, interrupt after the merchant receives the
   payment. Reopen and use **Check access**. Verify one entitlement and the
   same debit with no second delivery. Switch wallet profiles and verify
   the other profile cannot retry or read the original purchase.
4. Interrupt after the wallet commits and before any signed result reaches
   the browser. Reopen with the same wallet profile. **Check access** is free.
   **Retry original delivery** must find the original outpoint and unlock the
   page without another approval. Verify one wallet debit, one merchant
   payment and one access record, tied to that outpoint.
5. Interrupt before the wallet can sign. When neither the browser nor the
   wallet can prove a payment, the page must stay locked and explain how to
   check the original attempt. Verify zero completed debits, payments and
   entitlements, including after reopening.

Check the rendered controls on both mobile browsers and the desktop wallet.
Record the stage, observed control, effect and device fidelity. Keep payment
envelopes and private wallet records in the scoped evidence store.
