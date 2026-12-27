/* eslint-disable prettier/prettier */
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import { PrismaClientExceptionFilter } from './common/filters/prisma-exception.filter';

import * as cookieParser from 'cookie-parser';
async function bootstrap() {

  if (process.env.NODE_ENV === 'production') {
    console.log = () => { };
  }
  
  const app = await NestFactory.create(AppModule, {
    logger:
      process.env.NODE_ENV === 'production'
        ? ['error', 'warn']
        : ['log', 'error', 'warn', 'debug', 'verbose'],
  });
  
  app.use(cookieParser());
  app.useGlobalFilters(new PrismaClientExceptionFilter());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    })
  );
  console.log(process.env.PORT);
  app.enableCors({
     origin:
    process.env.NODE_ENV === 'production'
      ? 'https://nestfinity-chat-app.vercel.app'
      : 'http://localhost:3000',
    credentials: true,              // ✅ allow cookies
  });
  await app.listen(process.env.PORT ?? 3000);

}
bootstrap();
