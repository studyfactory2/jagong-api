import { IsNotEmpty, IsString, Length } from 'class-validator';

export class LoginInput {
  @IsNotEmpty()
  @IsString()
  @Length(1, 50)
  name: string;

  @IsNotEmpty()
  @IsString()
  @Length(4, 4)
  pin: string;
}
