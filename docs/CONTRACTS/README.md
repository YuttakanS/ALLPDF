# Contracts (`docs/CONTRACTS/`)

What the parts of the app promise each other:

- `worker-protocol.contract.md`: the messages between the main thread and the PDF worker.
- `engine.contract.md`: `PdfDocument`, the main-thread handle of a document.

The type lists in both files are checked against the source by
`tests/unit/contracts.test.ts`.
