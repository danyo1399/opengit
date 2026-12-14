---
status: implemented
tags: ["#issues", "#github", "#gitlab", "#attachments", "#images"]
created: 2026-12-14
updated: 2026-12-14
---

# Attach images when creating an issue

## Context

The Create New Issue form only supports plain-text titles and Markdown descriptions. When a user wants to include screenshots or diagrams, they have to create the issue first and then open it on the hosting service's website to upload and embed images.

Supporting inline image attachments at issue creation time allows users to paste, drag-and-drop, or select one or more images directly in the Create New Issue form so the created issue opens with those images already uploaded and rendered inline.

## Goals

- Allow users to stage one or more images when creating a new issue on supported hosting services (GitHub and GitLab) via clipboard paste into the description field, drag-and-drop onto the form, or a file picker.
- Represent staged images inline as Markdown image placeholders in the description so users can position them or customize their alt text before submission.
- Display validation errors, staged image previews, and upload progress clearly during staging and creation.
- Render uploaded images inline when viewing the newly created issue.

## Non-goals

- Supporting image attachments when creating Azure DevOps work items (Azure DevOps has no first-class inline issue attachment API; work item creation remains text-only and image attachment controls are omitted for Azure DevOps repositories).
- Supporting non-image files or video attachments.
- Uploading or pasting images when editing existing issue descriptions or writing issue comments.
- Supporting image uploads on self-hosted GitHub Enterprise Server instances (GitHub's user-attachment upload endpoint is unavailable on GitHub Enterprise Server).

## Functional requirements

- **FR-1** — On supported services (GitHub and GitLab), pasting an image from the clipboard into the description field must stage that image without altering normal plain-text paste behaviour.
- **FR-2** — On supported services, dragging and dropping image files onto the issue creation form or selecting files via an attach button must stage those images identically to clipboard paste.
- **FR-3** — Staging an image must insert a Markdown image placeholder referencing that staged image at the current description cursor position (or cleanly separated by blank lines), and removing a staged image must remove its corresponding placeholder from the description.
- **FR-4** — Users must be able to stage multiple images on a single issue, inspect staged image thumbnails with click-to-preview, and remove individual staged images before submitting.
- **FR-5** — The system must validate staged images before upload, accepting only PNG, JPEG, GIF, WebP, and SVG images that are non-empty, at most 10 MB per image, and at most 20 images per issue, and must display a clear error when invalid or oversized files are rejected while keeping valid images in the batch.
- **FR-6** — During submission with staged images, the system must display upload and creation progress until the issue is created or an error occurs.
- **FR-7** — If image validation, upload, or issue creation fails, the system must display an actionable error message and preserve the user's title, description, and staged images so the user can retry or adjust them.
- **FR-8** — Once the issue is created on GitHub or GitLab, every uploaded image must be embedded as an inline Markdown image link in the issue body (preserving any user-edited position and alt text, and appending any uploaded image whose placeholder was removed from the text) and render inline when viewing the issue.
- **FR-9** — On Azure DevOps repositories, the issue creation form must omit image attachment controls, and attempting to submit staged images to Azure DevOps must be rejected with a clear error.

## Technical requirements

- **TR-1** — The issue creation input contract must optionally carry staged image payloads (client identifier, filename, MIME type, base64-encoded bytes, and optional alt text) alongside title, body, labels, and assignees, and the main process must emit per-repository progress events during image upload and issue creation.
- **TR-2** — When creating a GitHub issue with staged images using a stored token, the main process must resolve the numeric repository ID, upload each image's raw bytes with `Content-Type: application/octet-stream` and `content_type` / `name` / `repository_id` parameters to GitHub's user-attachments upload endpoint (`uploads.github.com/user-attachments/assets` or `uploads.<host>` for `*.ghe.com` tenants, rejecting GitHub Enterprise Server hosts), embed the returned asset URLs in the body, and create the issue in a single `POST` request; when no stored token is held, the main process must stage sanitized temporary files and invoke `gh issue create --attach` (falling back to the token from `gh auth token` if the installed `gh` version lacks `--attach`).
- **TR-3** — When creating a GitLab issue with staged images, the main process must upload each image via `POST /projects/:id/uploads` using `glab api --form`, embed the returned upload URLs in the issue description, create the issue, and resolve project-relative `/uploads/...` or `/-/project/.../uploads/...` Markdown URLs to full project URLs when viewing GitLab issues.
- **TR-4** — Any temporary files created for CLI-based uploads must use sanitized, collision-free filenames inside an isolated temporary directory and be removed unconditionally after issue creation succeeds or fails.
- **TR-5** — Requests without staged images must follow the existing single-step issue creation path without extra repository-lookup or upload requests.
- **TR-6** — Image validation, Markdown placeholder manipulation, provider upload request/error handling, and end-to-end creation and inline rendering must be covered by unit tests (with a stand-in HTTP API) and Electron E2E tests (against stand-in CLIs).

## Constraints

### Functional constraints

- **C-1** — GitHub image uploads require repository write access (`WRITE`, `MAINTAIN`, or `ADMIN`) on `github.com` or `*.ghe.com`; GitHub Enterprise Server and Azure DevOps are constrained by platform API limitations.
- **C-2** — On the GitHub token path, uploading images before creating the issue ensures an upload failure never leaves behind a half-created orphan issue without its screenshots.

### Technical constraints

- **C-3** — Must run in Electron and Node 22 across macOS, Linux, and Windows without adding new native dependencies, while keeping `CreateIssueInput` backwards-compatible when no images are attached.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (pasting an image from the clipboard into the description stages it and inserts a Markdown placeholder while plain-text paste still works normally) |
| FR-2 | Electron E2E test (dropping an image file onto the form and selecting files via the attach input both stage images identically to paste) |
| FR-3 | Unit tests and Electron E2E test (staging inserts `![...](attachment:...)` placeholders; removing a staged image removes its placeholder from the description) |
| FR-4 | Unit tests and Electron E2E test (multiple images stage with preview chips and individual removal) |
| FR-5 | Unit tests and Electron E2E test (unsupported file types, empty files, files over 10 MB, and batch limits report clear errors without breaking valid files) |
| FR-6 | Unit tests and Electron E2E test (upload and creation progress updates are emitted and displayed while submitting) |
| FR-7 | Unit tests (upload failures such as 404/413/422/429 reject with actionable messages without creating an orphan issue, and the UI retains staged images and body on error) |
| FR-8 | Unit tests and Electron E2E tests (GitHub and GitLab issue creation embeds uploaded image URLs in-place and the created issue renders images inline) |
| FR-9 | Electron E2E test and main-process check (Azure DevOps hides image attachment controls and rejects staged images) |
| TR-1 | TypeScript check, unit tests, and Electron E2E tests verifying shared input and progress event contract |
| TR-2 | Unit tests against stand-in HTTP API and Electron E2E test against stand-in `gh` verifying `uploads.github.com/user-attachments/assets`, `gh --attach`, and GHES rejection |
| TR-3 | Unit tests and Electron E2E test against stand-in `glab` verifying `projects/:id/uploads` upload and relative URL resolution |
| TR-4 | Unit tests for filename sanitization/deduplication and verified temp-directory cleanup after CLI upload |
| TR-5 | Existing unit and E2E tests without images pass with no extra network calls |
| TR-6 | Passing `pnpm typecheck`, unit test suite, and Electron E2E suites for GitHub, GitLab, and Azure DevOps |
