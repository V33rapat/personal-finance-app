import {
  IsNotEmpty,
  IsNumber,
  IsString,
  IsOptional,
  IsUUID,
  Min,
} from 'class-validator';

export class AllocationDestinationDto {
  @IsOptional()
  @IsUUID()
  source_wallet_id?: string;
  @IsString()
  @IsNotEmpty()
  wallet_id: string;

  @IsNumber()
  @Min(0.01, { message: 'Amount must be greater than 0' })
  amount: number;
}
