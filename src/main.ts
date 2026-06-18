import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  const config = new DocumentBuilder()
    .setTitle('Hybrid Cache Demo')
    .setDescription(
      'Two-tier cache (L1 in-memory + L2 Redis) with Redis Pub/Sub backplane.\n\n' +
      'Run two instances on ports 3001 and 3002. ' +
      'Watch the logs to see L1/L2 hits and backplane invalidations.',
    )
    .setVersion('1.0')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api', app, document);

  const port = process.env.PORT ?? 3001;
  await app.listen(port);
  console.log(`Instance running on port ${port} [pid=${process.pid}]`);
  console.log(`Swagger UI: http://localhost:${port}/api`);
}
bootstrap();
