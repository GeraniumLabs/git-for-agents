# The image Mergery runs each project's checks in. The full Node image already
# has git, python3 and a compiler, which covers `npm ci && npm test` with
# native modules; add what your projects need.
FROM node:22-bookworm

#setup go
# System deps (gcc/libc6-dev required for `go test -race`)
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*

# Go 1.26.0 (matches controlplane/go.mod and runner/go.mod)
ARG GO_VERSION=1.26.0
ARG TARGETARCH=amd64
RUN curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${TARGETARCH}.tar.gz" \
      | tar -C /usr/local -xz
ENV PATH="/usr/local/go/bin:${PATH}"

# Optional: Helm (for linting/templating runner/charts/*)
ARG HELM_VERSION=3.16.4
RUN curl -fsSL "https://get.helm.sh/helm-v${HELM_VERSION}-linux-${TARGETARCH}.tar.gz" \
      | tar -C /tmp -xz \
    && mv "/tmp/linux-${TARGETARCH}/helm" /usr/local/bin/helm \
    && rm -rf "/tmp/linux-${TARGETARCH}"

RUN mkdir -p /work
WORKDIR /work
# Mergery runs each check with exec; the container just stays up between them.
CMD ["sleep", "infinity"]
