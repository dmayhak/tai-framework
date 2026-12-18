# The base image for TAI's unattended service containers (TAI-868, TAI-869).
# It says what is installed and never what is granted: credentials, mounts and network are the service's own config.
# The service builds it only from the default branch, so a change here is a PR a person merges (the ADR's four rules).
FROM docker.io/library/node:24-bookworm-slim@sha256:987aaf3d2df4ec9686fff519d7a4f88b30843b1eed8576c14a045db49fcced96
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code@2.1.352
