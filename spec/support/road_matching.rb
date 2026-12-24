# frozen_string_literal: true

# vicquick fork: every new track is matched to real streets by Valhalla in a
# background job. Specs that run those jobs get "not available", which leaves
# the recorded line in place. A spec can register its own answer on top.
RSpec.configure do |config|
  config.before do
    stub_request(:post, %r{:8002/trace_(route|attributes)\z}).to_return(status: 503)
  end
end
