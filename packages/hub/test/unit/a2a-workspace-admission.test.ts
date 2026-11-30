import { describe, expect, it } from 'vitest'
import {
  admitInboundWorkspace,
  type InboundWorkspaceRequest,
  REPO_WORKSPACE_REQUEST,
} from '../../src/runtime/a2a-workspace-admission'
import { DEFAULT_INBOUND_POLICY, type InboundPolicy } from '../../src/storage/queries/a2a-remotes'

function policy(overrides: Partial<InboundPolicy> = {}): InboundPolicy {
  return { ...DEFAULT_INBOUND_POLICY, allowedDomains: [], ...overrides }
}

function snapshot(overrides: Partial<InboundWorkspaceRequest> = {}): InboundWorkspaceRequest {
  return { mode: 'snapshot', secrets: 'none', ...overrides }
}

describe('入站工作区准入', () => {
  it('旧的仓库请求在默认策略下放行', () => {
    expect(admitInboundWorkspace(DEFAULT_INBOUND_POLICY, REPO_WORKSPACE_REQUEST)).toBeUndefined()
  })

  it('仓库模式拒绝快照请求，快照模式拒绝仓库请求', () => {
    expect(admitInboundWorkspace(policy({ workspaceMode: 'repo' }), snapshot())?.code).toBe(
      'WORKSPACE_MODE_REJECTED',
    )
    expect(
      admitInboundWorkspace(policy({ workspaceMode: 'snapshot' }), REPO_WORKSPACE_REQUEST)?.code,
    ).toBe('WORKSPACE_MODE_REJECTED')
    expect(admitInboundWorkspace(policy({ workspaceMode: 'snapshot' }), snapshot())).toBeUndefined()
  })

  it('不接受敏感文件时整条拒绝，而不是剔除', () => {
    const reject = admitInboundWorkspace(
      policy({ workspaceMode: 'snapshot', secretsMode: 'deny' }),
      snapshot({ secrets: 'included' }),
    )
    expect(reject?.code).toBe('SECRETS_REJECTED')

    expect(
      admitInboundWorkspace(
        policy({ workspaceMode: 'snapshot', secretsMode: 'allow' }),
        snapshot({ secrets: 'included' }),
      ),
    ).toBeUndefined()
  })

  it('快照超过上限即拒绝，正好等于上限放行', () => {
    const limit = 1024
    expect(
      admitInboundWorkspace(
        policy({ workspaceMode: 'snapshot', maxWorkspaceBytes: limit }),
        snapshot({ bytes: limit + 1 }),
      )?.code,
    ).toBe('WORKSPACE_TOO_LARGE')
    expect(
      admitInboundWorkspace(
        policy({ workspaceMode: 'snapshot', maxWorkspaceBytes: limit }),
        snapshot({ bytes: limit }),
      ),
    ).toBeUndefined()
  })

  it('平台不同不拒绝：跨 OS 由回传路径白名单兜底（ADR 0040 §2.4/§4）', () => {
    expect(
      admitInboundWorkspace(
        policy({ workspaceMode: 'snapshot' }),
        snapshot({ platform: 'linux-x64' }),
      ),
    ).toBeUndefined()
  })
})
