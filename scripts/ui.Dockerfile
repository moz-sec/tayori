FROM mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f
RUN npm install --prefix /tmp/node24 node@24.22.1 npm@12.2.1
ENV PATH="/tmp/node24/node_modules/.bin:${PATH}" CI=true TZ=UTC
WORKDIR /workspace
CMD ["bash", "-ec", "npm ci && npm run test:visual"]
