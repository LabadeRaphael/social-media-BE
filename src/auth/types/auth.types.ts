export type SafeUser = {
  id: string;
  email: string;
  userName: string;
};

export type TokenPurpose =
  | 'email-verification'
  | 'resend-email-verification'
  | 'password-reset'
  | 'account-recovery'
  | 'email-change';