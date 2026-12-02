-- skillplane:roles=combined,control
-- AuthFn counts recent OTP challenges across purposes for the same email.
CREATE INDEX idx_authfn_otp_challenges_email_created_at
  ON authfn_otp_challenges (email, created_at, id);
