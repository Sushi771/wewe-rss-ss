export function operationDiagnostic(error: unknown) {
  return error &&
    typeof error === 'object' &&
    'message' in error &&
    typeof error.message === 'string'
    ? error.message
    : String(error ?? '');
}

export function failureMessage(
  error: unknown,
  fallback = '操作失败，请稍后重试。',
) {
  const raw = operationDiagnostic(error);
  if (
    raw.includes('XHS_SOURCE_HISTORY_REVIEW_REQUIRED') ||
    raw.includes('XHS_SOURCE_UNKNOWN_REJECTION_BLOCKED') ||
    raw.includes('XHS_SOURCE_VERIFICATION_BLOCKED')
  )
    return '小红书访问受限，请稍后再试或检查账号状态。';

  if (/401|UNAUTHORIZED|无权限|未登录|登录.*过期/.test(raw))
    return '登录已失效，请检查账号状态。';
  if (/403|FORBIDDEN|权限|授权/.test(raw)) return '当前账号无权执行此操作。';
  if (/SQLITE_FULL|SPACE_BUDGET|DISK_SPACE|空间不足|磁盘.*不足/.test(raw))
    return '磁盘空间不足，请清理后重试。';
  if (/验证|验证码|captcha/i.test(raw)) return '需要完成官方验证，请稍后再试。';
  if (/频控|频率|限流|429/.test(raw)) return '请求过于频繁，请稍后再试。';
  if (/分组名称|名称.*字符/.test(raw)) return '名称须为 1–80 个字符。';
  if (/已保存\s*\d+.*(未保存|失败)/.test(raw)) return raw;
  if (/一致性|身份.*不一致|数据检查|备份.*失败/.test(raw))
    return '本地数据异常，请稍后重试。';
  if (/回执|未收到有效|结果.*未确认/.test(raw))
    return '操作未确认，请刷新页面查看结果。';
  if (/目录.*不存在|路径.*不存在/.test(raw))
    return '保存目录不存在，请重新选择目录。';
  if (/文件夹.*(非空|仍有|不为空)/.test(raw))
    return '文件夹中仍有订阅，请先移出再删除。';
  if (/链接.*(无效|不支持)|请输入.*链接/.test(raw))
    return '链接无效或暂不支持，请检查后重试。';
  return fallback;
}
