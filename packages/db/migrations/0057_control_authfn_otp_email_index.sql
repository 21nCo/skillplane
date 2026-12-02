-- skillplane:roles=combined,control
-- AuthFn counts recent OTP challenges across purposes for the same email.
-- Abort this transaction if the table is busy or the build takes too long.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
CREATE INDEX idx_authfn_otp_challenges_email_created_at
  ON authfn_otp_challenges (email, created_at, id);
SET LOCAL statement_timeout TO DEFAULT;
SET LOCAL lock_timeout TO DEFAULT;
