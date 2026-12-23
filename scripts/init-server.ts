import { Test, TestingModule } from '@nestjs/testing';
import { ServerModule } from '../src/server/server.module.js';

const run = async () => {
  const moduleFixture: TestingModule = await Test.createTestingModule({
    imports: [ServerModule],
  }).compile();
  const app: any = moduleFixture.createNestApplication();
  await app.init();
  await app.close();
  process.exit(0);
};
run().catch((error) => {
  console.error(error);
  process.exit(1);
});
