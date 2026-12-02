import { Button, Input } from '@nextui-org/react';
import { setAuthCode } from '@web/utils/auth';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { privateOnlineMode, serverOriginUrl } from '@web/utils/env';
import { toast } from 'sonner';

const LoginPage = () => {
  const [codeValue, setCodeValue] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const navigate = useNavigate();

  const handleSubmit = async () => {
    if (submitting) return;
    if (!codeValue.trim()) {
      toast.warning('请输入登录码');
      return;
    }
    if (privateOnlineMode) {
      setSubmitting(true);
      try {
        const response = await fetch(`${serverOriginUrl}/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ code: codeValue }),
        });
        if (!response.ok) {
          toast.error('登录码无效');
          return;
        }
        setCodeValue('');
        window.location.assign('/dash/');
      } catch {
        toast.error('登录请求失败，请检查网络连接或服务状态');
      } finally {
        setSubmitting(false);
      }
      return;
    }
    setAuthCode(codeValue);
    navigate('/', { replace: true });
  };

  return (
    <div className="rounded-large bg-content1 shadow-small m-auto mt-[10vh] flex w-full max-w-sm flex-col gap-4 px-8 pb-10 pt-6">
      <Input
        value={codeValue}
        onValueChange={setCodeValue}
        label="AuthCode"
        placeholder="请输入登录码"
        isDisabled={submitting}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void handleSubmit();
        }}
      />
      <Button
        color="primary"
        isLoading={submitting}
        isDisabled={submitting}
        onPress={() => void handleSubmit()}
      >
        确认
      </Button>
    </div>
  );
};

export default LoginPage;
