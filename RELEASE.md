# Release Management Guide

This guide explains how to create releases with automatic version bumping and tagging.

## 🖱️ Release from GitHub

`master` only accepts changes through pull requests, so a release goes through a PR you review:

1. Open **Actions → Release → Run workflow** on `master` and pick the bump: `patch`, `minor` or `major`.
2. The workflow pushes a `release/vX.Y.Z` branch with the version bump and opens a **draft** PR.
3. Review it and click **Ready for review**. That starts CI and CodeQL (they don't start on PRs a workflow opens). Merge when green.
4. The merge changes the version in `package.json`, so the Release workflow tags `vX.Y.Z` and starts the CI/CD pipeline on the tag, which publishes to npm, Docker Hub and GitHub Releases.

To cancel, close the PR and delete its branch. Bumping the version in any other PR releases it the same way once merged.

Requires **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**.

The local flow below still works.

## 🚀 Quick Release Workflow

### Patch Release (Bug fixes)

```bash
# Test everything first
npm test && npm run lint && npm run build

# Bump version and create tag
npm run release:patch

# Push to trigger CI/CD
npm run release:push
```

### Minor Release (New features)

```bash
# Test everything first
npm test && npm run lint && npm run build

# Bump version and create tag
npm run release:minor

# Push to trigger CI/CD
npm run release:push
```

### Major Release (Breaking changes)

```bash
# Test everything first
npm test && npm run lint && npm run build

# Bump version and create tag
npm run release:major

# Push to trigger CI/CD
npm run release:push
```

## 🔧 What Happens Automatically

### Local (npm run release:\*)

1. **Version Bump**: Updates `package.json` version
2. **Git Commit**: Creates commit with version message
3. **Git Tag**: Creates tag like `v1.2.3`

### CI/CD Pipeline (npm run release:push)

1. **Security Scan**: CodeQL + npm audit
2. **Multi-Platform Tests**: Node 22.x + 24.x on Ubuntu and macOS
3. **Docker Build**: Multi-platform container images
4. **NPM Publish**: Package published to npm registry with trusted publishing/OIDC
5. **Docker Push**: Images pushed to Docker Hub
6. **GitHub Release**: Auto-generated with changelog

## 📋 Version Strategy

- **Patch (0.1.0 → 0.1.1)**: Bug fixes, security updates, documentation
- **Minor (0.1.0 → 0.2.0)**: New features, performance improvements
- **Major (0.1.0 → 1.0.0)**: Breaking changes, API changes

## 🛡️ Quality Gates

All releases automatically trigger:

- ✅ **223 Unit Tests** across all components
- ✅ **Integration Tests** with real APIs
- ✅ **Performance Tests** (P50 < 300ms)
- ✅ **Security Scanning** (CodeQL + npm audit)
- ✅ **Multi-Platform** compatibility testing
- ✅ **Docker Image** security scanning

## 🔐 NPM Trusted Publishing

The `publish-npm` job in `.github/workflows/ci.yml` publishes with npm trusted publishing instead of a long-lived `NPM_TOKEN`. The package's npm settings must point to the GitHub Actions provider with workflow filename `ci.yml` and the `npm publish` action allowed.

Trusted publishing requires a GitHub-hosted runner, `id-token: write` permission on the publish job, npm CLI 11.5.1 or later, and Node.js 22.14.0 or later. The release job uses Node.js 24 and disables package-manager caching for the publish build.

## 🐳 Docker Hub Access Token

The `publish-docker` job logs in to Docker Hub with a personal access token (PAT), never the account password. It needs:

- Repository secret `DOCKERHUB_USERNAME`: the Docker Hub account (`dimitrisk`)
- Repository secret `DOCKERHUB_TOKEN`: a Docker Hub PAT with **Read & Write** access

Create the PAT in Docker Hub under Account settings → Personal access tokens, and add both as secrets under GitHub → Settings → Secrets and variables → Actions. When the PAT expires, generate a new one and update `DOCKERHUB_TOKEN`; tag pushes fail at the Docker login step until you do.

## 📦 Release Artifacts

Each release creates:

- 📦 **NPM Package**: `npm install @dimitrk/mcp-search@latest`
- 🐳 **Docker Image**: `docker pull dimitrisk/mcp-search:latest`
- 📝 **GitHub Release**: With auto-generated changelog
- 📊 **Coverage Report**: Test coverage metrics

## 🔄 Rollback Process

If something goes wrong:

```bash
# Rollback local changes
git reset --hard HEAD~1
git tag -d v1.2.3

# Rollback remote (if already pushed)
git push origin :refs/tags/v1.2.3
git push origin +HEAD~1:main

# Manual NPM unpublish (if needed, within 24h)
npm unpublish @dimitrk/mcp-search@1.2.3
```

## 🧪 Pre-Release Testing

Before any release:

```bash
# Full test suite
npm test

# Performance validation
npm run test:performance

# Health check
npm run health

# Integration test with real environment
npm run test:integration

# Build verification
npm run build

# CLI testing
node dist/cli.js health
```

## 📈 Release Checklist

- [ ] All tests passing (`npm test`)
- [ ] No linting errors (`npm run lint`)
- [ ] Build successful (`npm run build`)
- [ ] Documentation updated
- [ ] CHANGELOG.md updated (optional - auto-generated)
- [ ] Version type chosen (patch/minor/major)
- [ ] CI/CD pipeline ready

## 🔍 Monitoring Releases

After release:

- Check **GitHub Actions** for build status
- Verify **NPM package** availability
- Test **Docker image** pull
- Monitor **error rates** in production
- Check **test coverage** reports

---

**🎯 The goal is zero-friction, automated releases with maximum quality assurance!**
