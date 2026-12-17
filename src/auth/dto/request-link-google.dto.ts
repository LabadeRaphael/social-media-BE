import { IsNotEmpty, IsString } from 'class-validator';

export class RequestGoogleLinkDto {
  @IsString()
  @IsNotEmpty()
  password!: string;
}