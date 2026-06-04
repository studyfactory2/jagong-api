import { IsNotEmpty, IsString, Length } from 'class-validator';

export class LoginInput {
  @IsNotEmpty()
  @IsString()
  name: string;

  @IsNotEmpty()
  @IsString()
  @Length(4, 4)
  password: string;
}
