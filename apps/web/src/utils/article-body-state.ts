export function articleBodyState(bodyCached: boolean) {
  return {
    current: bodyCached ? '正文已保存' : '无正文',
    needsBody: !bodyCached,
  };
}
