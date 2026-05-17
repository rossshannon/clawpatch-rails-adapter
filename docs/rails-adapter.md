# Rails Adapter Notes

This branch adds first-pass Ruby on Rails support to Clawpatch.

The goal is not just to recognise `.rb` files. The mapper splits Rails applications into product-shaped review slices so review prompts have the right ownership, context, and failure modes.

## What It Adds

- Ruby project detection from `Gemfile` and `Rakefile`.
- Bundler package-manager detection.
- Ruby default commands using `bundle exec rubocop --format simple` and `bundle exec rspec`.
- A Rails feature mapper covering:
  - `Gemfile` / `Gemfile.lock`
  - `Rakefile` and `lib/tasks/*.rake`
  - models, controllers, services, jobs, mailers, policies, validators, decorators, queries, forms, channels
  - `app/javascript` as UI-flow slices for Rails + React/Vite apps
  - Rails config files
  - database migrations with schema context
  - `lib/custom_cops`
  - view templates under `app/views`
- RSpec-aware nearby-test discovery for common Rails paths.
- Rails/Ruby-specific review guidance injected only for features tagged `rails` or `ruby`.

## Review Guidance

Rails-tagged review prompts now explicitly ask the model to check:

- controller auth, authorisation, tenant scoping, strong params, CSRF-sensitive actions, redirects, and API contract mismatches
- model/form/validator callbacks, transaction boundaries, enum/state-machine transitions, uniqueness/race bugs, and tenant/data leakage
- service/job/mailer idempotency, retry safety, external API failure handling, secret handling, background job concurrency, and partial-write rollback behavior
- query/decorator/serializer/view N+1s, unsafe rendering, escaping, JSON contract drift, and accidental exposure of internal data
- migration reversibility, destructive changes, nullable/backfill rollout safety, concurrent index safety, lock-heavy operations, and data-loss risks
- Rails + React/Vite API contract assumptions, stale state, loading/error handling, and auth-sensitive UI branching
- RuboCop/RSpec/build gates, allow-failure security scanners, generated todo files, and silent spec skipping

## Why This Shape

Rails apps often hide review-relevant behavior across conventions rather than explicit imports. The mapper therefore groups by Rails responsibility and trust boundary instead of treating every Ruby file as a generic library.

That gives Clawpatch better review prompts for the bugs Rails apps actually tend to have: tenant leaks, skipped auth, unsafe background retries, destructive migrations, N+1s, callback side effects, and Rails/React API drift.

