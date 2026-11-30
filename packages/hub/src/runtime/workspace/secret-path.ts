/**
 * “什么算密钥文件”的唯一口径（采集、脱敏、准入共用）。
 *
 * 只做基于文件名的粗判：真正判断“哪些字节是秘密”要靠 `redact.ts` 从内容里抽值。
 * 口径保守一点没关系——多判一个文件只意味着多红几行；漏判才会把密钥带出去。
 */
export function isSecretPath(path: string): boolean {
  const basename = path.slice(path.lastIndexOf('/') + 1)
  return (
    basename === '.env' ||
    basename.startsWith('.env.') ||
    basename === '.npmrc' ||
    basename === '.netrc' ||
    basename === '.pypirc' ||
    basename.endsWith('.pem') ||
    basename.endsWith('.key') ||
    basename.endsWith('.p12') ||
    basename.endsWith('.pfx') ||
    basename.startsWith('id_rsa') ||
    basename.startsWith('id_ed25519') ||
    basename.startsWith('id_ecdsa')
  )
}
