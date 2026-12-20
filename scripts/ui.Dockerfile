ARG PLAYWRIGHT_VERSION=1.64.1
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f
ARG PLAYWRIGHT_VERSION
RUN npm install --prefix /tmp/node24 node@24.22.1 npm@12.2.1
ENV PATH="/tmp/node24/node_modules/.bin:${PATH}" CI=true TZ=UTC
WORKDIR /opt/visual
RUN npm install --ignore-scripts --no-audit --no-fund "@playwright/test@${PLAYWRIGHT_VERSION}"
RUN npm pkg set type=module
COPY apps/app/playwright.config.ts apps/app/playwright.visual.config.ts ./
COPY apps/app/e2e/visual.visual.spec.ts ./e2e/
WORKDIR /workspace
ENV PLAYWRIGHT_APP_DIR=/workspace/apps/app
COPY scripts/run-visual.sh /opt/visual/
CMD ["bash", "/opt/visual/run-visual.sh"]
