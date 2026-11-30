import glob from 'glob'
import path from 'path'
import webpack from 'webpack'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'

export default (env, argv) => {
  const require = createRequire(import.meta.url)
  const __filename = fileURLToPath(import.meta.url)
  const __dirname = path.dirname(__filename)

  return {
    entry: glob.sync('./test/**/*.js', { ignore: ['./test/utils/relay.js'] }),
    output: {
      filename: '../test/browser/bundle.js'
    },
    target: 'web',
    mode: 'development',
    devtool: 'source-map',
    externals: {
      fs: '{ existsSync: () => true }',
      'fs-extra': '{ copy: () => {} }',
      rimraf: '{ rimraf: () => {} }'
    },
    optimization: {
      splitChunks: false
    },
    plugins: [
      new webpack.optimize.LimitChunkCountPlugin({
        maxChunks: 1
      }),
      new webpack.ProvidePlugin({
        process: 'process/browser',
        Buffer: ['buffer', 'Buffer']
      }),
      new webpack.DefinePlugin({
        'process.env.IS_BROWSER': JSON.stringify(true),
        'process.env.NODE_DEBUG': JSON.stringify(process.env.NODE_DEBUG)
      }),
      new webpack.NormalModuleReplacementPlugin(
        /@libp2p[\\/]http-utils[\\/]dist[\\/]src[\\/]stream-to-socket\.js$/,
        path.resolve(__dirname, 'stream-to-socket-stub.js')
      )
    ],
    resolve: {
      modules: [
        'node_modules',
        path.resolve(__dirname, '../node_modules')
      ],
      fallback: {
        path: require.resolve('path-browserify'),
        crypto: false,
        process: false,
        net: false
      }
    },
    resolveLoader: {
      modules: [
        'node_modules',
        path.resolve(__dirname, '../node_modules')
      ],
      extensions: ['.js', '.json'],
      mainFields: ['loader', 'main']
    }
  }
}
