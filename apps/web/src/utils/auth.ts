export const getAuthCode = (): string | null => {
  try {
    return window.localStorage.getItem('authCode');
  } catch {
    return null;
  }
};

export const setAuthCode = (authCode: string | null) => {
  try {
    if (!authCode) {
      window.localStorage.removeItem('authCode');
      return;
    }
    window.localStorage.setItem('authCode', authCode);
  } catch {
    // Ignore storage write errors in restricted browsing contexts.
  }
};
