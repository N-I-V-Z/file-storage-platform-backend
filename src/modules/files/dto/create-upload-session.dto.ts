import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

export class CreateUploadSessionDto {
  @IsString()
  @MaxLength(255)
  originalName!: string;

  @IsString()
  @MaxLength(100)
  contentType!: string;

  @IsInt()
  @Min(1)
  sizeBytes!: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  folderName?: string;
}
