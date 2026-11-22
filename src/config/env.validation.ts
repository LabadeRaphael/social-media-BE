import * as Joi from 'joi';
export const envValidator = Joi.object({
  // App
  PORT: Joi.number().default(3003),
  NODE_ENV: Joi.string().valid('development', 'production').default('development'),

  // Database
  DATABASE_URL: Joi.string().uri().required(),
  
  // Auth
  JWT_ACCESS_SECRET: Joi.string().min(32).required(),
  JWT_REFRESH_SECRET: Joi.string().min(32).required(),
  JWT_RESETPSW_SECRET: Joi.string().min(32).required(),
  JWT_RECOVER_ACT_SECRET: Joi.string().min(32).required(),
  JWT_CHANGE_EMAIL_SECRET: Joi.string().min(32).required(),
  JWT_VERIFY_EMAIL_SECRET: Joi.string().min(32).required(),
  JWT_ACCESS_EXPIRATION: Joi.string().default('2m'),
  JWT_REFRESH_EXPIRATION: Joi.string().default('7d'),
  JWT_RESETPSW_EXPIRATION: Joi.string().default('15m'),
  JWT_RECOVER_ACT_EXPIRATION: Joi.string().default('15m'),
  JWT_CHANGE_EMAIL_EXPIRATION: Joi.string().default('15m'),
  JWT_VERIFY_EMAIL_EXPIRATION: Joi.string().default('15m'),
  JWT_TOKEN_AUDIENCE:Joi.string().default('Nestfinity'),
  JWT_TOKEN_ISSUER:Joi.string().default('Nestfinity'),
  
  //BREVO
  BREVO_API_KEY:Joi.string().min(32).required(), 
  BREVO_SENDER_EMAIL:Joi.string().required(),
  BREVO_SENDER_NAME:Joi.string().default('Nestfinity'),
});
